using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Storage;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using MusicPlayer.Api.Contracts;
using MusicPlayer.Api.Data;
using IArtistProvider = MusicPlayer.Api.Services.Identification.IArtistProvider;
using IAlbumProvider = MusicPlayer.Api.Services.Identification.IAlbumProvider;
using SafeImageFetcher = MusicPlayer.Api.Services.Identification.SafeImageFetcher;
using TagLib;

namespace MusicPlayer.Api.Services;

public sealed class MusicLibraryService(
    MusicDbContext database,
    IWebHostEnvironment environment,
    IMusicBrainzClient musicBrainz,
    ILogger<MusicLibraryService> logger,
    MusicLibraryBrowseService browseService,
    ImageWebpService imageWebp,
    IEnumerable<IAlbumProvider>? albumProviders = null,
    IProviderSettingsService? providerSettings = null,
    SafeImageFetcher? safeImageFetcher = null,
    IEnumerable<IArtistProvider>? artistProviders = null) : IMusicLibraryService
{
    private const int MaximumCoverFileSize = 10 * 1024 * 1024;

    private static readonly HashSet<string> SupportedExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".mp3", ".flac", ".wav",
    };

    private static readonly string[] CoverFileNames =
    [
        "Folder.jpg", "folder.jpg", "Folder.jpeg", "folder.jpeg", "Folder.png", "folder.png", "Folder.webp", "folder.webp", "Folder.gif", "folder.gif",
        "cover.jpg", "Cover.jpg", "cover.jpeg", "Cover.jpeg", "cover.png", "Cover.png", "cover.webp", "Cover.webp", "cover.gif", "Cover.gif",
        "album.jpg", "Album.jpg", "album.jpeg", "Album.jpeg", "album.png", "Album.png", "album.webp", "Album.webp", "album.gif", "Album.gif",
        "front.jpg", "Front.jpg", "front.jpeg", "Front.jpeg", "front.png", "Front.png", "front.webp", "Front.webp", "front.gif", "Front.gif",
        "AlbumArt.jpg", "AlbumArtSmall.jpg",
    ];

    public async Task<IReadOnlyList<SourceRootResponse>> GetRootsAsync(CancellationToken cancellationToken) =>
        await database.SourceRoots.AsNoTracking()
            .OrderBy(root => root.Name)
            .Select(root => new SourceRootResponse(
                root.Id,
                root.Name,
                root.Path,
                root.Tracks.Count(track => track.IsAvailable),
                root.IsEnabled))
            .ToListAsync(cancellationToken);

    public async Task<SourceRootResponse> AddRootAsync(CreateSourceRootRequest request, CancellationToken cancellationToken)
    {
        var fullPath = Path.GetFullPath(request.Path.Trim());
        if (!Directory.Exists(fullPath))
        {
            throw new ArgumentException("The source folder does not exist.");
        }

        var attributes = System.IO.File.GetAttributes(fullPath);
        if ((attributes & FileAttributes.ReparsePoint) != 0)
        {
            throw new ArgumentException("A source folder cannot be a symbolic link or junction.");
        }

        EnsureOutsideWebRoot(fullPath);
        if (await database.SourceRoots.AnyAsync(root => root.Path.ToUpper() == fullPath.ToUpper(), cancellationToken))
        {
            throw new InvalidOperationException("This source folder is already configured.");
        }

        var root = new MusicSourceRoot { Name = request.Name.Trim(), Path = Path.TrimEndingDirectorySeparator(fullPath) };
        database.SourceRoots.Add(root);
        await database.SaveChangesAsync(cancellationToken);
        return new SourceRootResponse(root.Id, root.Name, root.Path, 0, root.IsEnabled);
    }

    public async Task<bool> RemoveRootAsync(int rootId, CancellationToken cancellationToken)
    {
        await using var transaction = await database.Database.BeginTransactionAsync(cancellationToken);
        await database.Tracks.Where(track => track.SourceRootId == rootId).ExecuteDeleteAsync(cancellationToken);
        await database.Folders.Where(folder => folder.SourceRootId == rootId).ExecuteDeleteAsync(cancellationToken);
        var removedRoots = await database.SourceRoots.Where(source => source.Id == rootId).ExecuteDeleteAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return removedRoots > 0;
    }

    public async Task<DatabaseCleanupResponse> CleanDatabaseAsync(
        Action<int, int, string> reportProgress,
        CancellationToken cancellationToken)
    {
        var roots = await database.SourceRoots.AsNoTracking()
            .Where(root => root.IsEnabled)
            .OrderBy(root => root.Name)
            .ToListAsync(cancellationToken);
        var skippedRoots = new List<string>();
        var removedTracks = 0;
        var removedFolders = 0;

        for (var index = 0; index < roots.Count; index++)
        {
            var root = roots[index];
            cancellationToken.ThrowIfCancellationRequested();
            var tracks = await database.Tracks
                .Where(track => track.SourceRootId == root.Id)
                .ToListAsync(cancellationToken);
            var folders = await database.Folders
                .Where(folder => folder.SourceRootId == root.Id)
                .ToListAsync(cancellationToken);
            var missingTracks = new List<MusicTrack>();
            var missingFolders = new List<MusicFolder>();
            try
            {
                var rootPath = Path.GetFullPath(root.Path);
                VerifyCleanupRoot(rootPath);
                var checkedDirectories = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (var track in tracks)
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    if (IsMissingCatalogPath(rootPath, track.RelativePath, expectDirectory: false, checkedDirectories))
                    {
                        missingTracks.Add(track);
                    }
                }

                var retainedFolderIds = tracks.Except(missingTracks).Select(track => track.FolderId).ToHashSet();
                foreach (var folder in folders)
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    if (folder.RelativePath.Length != 0
                        && !retainedFolderIds.Contains(folder.Id)
                        && IsMissingCatalogPath(rootPath, folder.RelativePath, expectDirectory: true, checkedDirectories))
                    {
                        missingFolders.Add(folder);
                    }
                }

                VerifyCleanupRoot(rootPath);
            }
            catch (Exception exception) when (exception is IOException or UnauthorizedAccessException
                                               or InvalidOperationException or ArgumentException)
            {
                logger.LogWarning(exception, "Database cleanup skipped source root {SourceRootId} ({RootName}).", root.Id, root.Name);
                skippedRoots.Add(root.Name);
                database.ChangeTracker.Clear();
                reportProgress(index + 1, roots.Count, $"Skipped {root.Name} (unavailable or unsafe)");
                continue;
            }

            await using var transaction = await database.Database.BeginTransactionAsync(cancellationToken);
            database.Tracks.RemoveRange(missingTracks);
            database.Folders.RemoveRange(missingFolders);
            await database.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
            removedTracks += missingTracks.Count;
            removedFolders += missingFolders.Count;
            database.ChangeTracker.Clear();
            reportProgress(index + 1, roots.Count, $"Checked {root.Name}");
        }

        return new DatabaseCleanupResponse(removedTracks, removedFolders, skippedRoots);
    }

    private static void VerifyCleanupRoot(string rootPath)
    {
        for (var directory = new DirectoryInfo(rootPath); directory is not null; directory = directory.Parent)
        {
            var attributes = System.IO.File.GetAttributes(directory.FullName);
            if ((attributes & FileAttributes.Directory) == 0 || (attributes & FileAttributes.ReparsePoint) != 0)
            {
                throw new InvalidOperationException("The configured source folder is unavailable or unsafe.");
            }
        }

        using var entries = Directory.EnumerateFileSystemEntries(rootPath).GetEnumerator();
        _ = entries.MoveNext();
    }

    private static bool IsMissingCatalogPath(
        string rootPath, string relativePath, bool expectDirectory, HashSet<string> checkedDirectories)
    {
        var normalized = NormalizeBrowsePath(relativePath);
        if (normalized.Length == 0)
        {
            throw new InvalidOperationException("A catalog entry has an empty path.");
        }

        var fullPath = ResolvePath(rootPath, normalized);
        var current = rootPath;
        var segments = Path.GetRelativePath(rootPath, fullPath).Split(
            [Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar],
            StringSplitOptions.RemoveEmptyEntries);
        for (var index = 0; index < segments.Length; index++)
        {
            if (checkedDirectories.Add(current))
            {
                using var entries = Directory.EnumerateFileSystemEntries(current).GetEnumerator();
                _ = entries.MoveNext();
            }

            current = Path.Combine(current, segments[index]);
            FileAttributes attributes;
            try
            {
                attributes = System.IO.File.GetAttributes(current);
            }
            catch (FileNotFoundException)
            {
                return true;
            }
            catch (DirectoryNotFoundException)
            {
                return true;
            }

            if ((attributes & FileAttributes.ReparsePoint) != 0)
            {
                throw new InvalidOperationException("A catalog path contains a symbolic link or junction.");
            }

            var isDirectory = (attributes & FileAttributes.Directory) != 0;
            if (index < segments.Length - 1 && !isDirectory)
            {
                throw new InvalidOperationException("A catalog directory is no longer a directory.");
            }

            if (index == segments.Length - 1)
            {
                if (isDirectory != expectDirectory)
                {
                    throw new InvalidOperationException("A catalog path has an unexpected filesystem type.");
                }

                return false;
            }
        }

        throw new InvalidOperationException("A catalog path could not be checked.");
    }

    public async Task<IReadOnlyList<MusicFolderResponse>> GetFoldersAsync(CancellationToken cancellationToken) =>
        await database.Folders.AsNoTracking()
            .OrderBy(folder => folder.SourceRootId)
            .ThenBy(folder => folder.RelativePath)
            .Select(folder => new MusicFolderResponse(folder.Id, folder.SourceRootId, folder.Name, folder.RelativePath))
            .ToListAsync(cancellationToken);

    public async Task<IReadOnlyList<MusicFolderBrowseEntryResponse>> GetLibraryFolderRootsAsync(
        CancellationToken cancellationToken) =>
        await database.SourceRoots.AsNoTracking()
            .Where(root => root.IsEnabled)
            .OrderBy(root => root.Name)
            .Select(root => new MusicFolderBrowseEntryResponse(root.Id, root.Name, string.Empty))
            .ToListAsync(cancellationToken);

    public async Task<MusicFolderContentsResponse?> BrowseLibraryFolderAsync(
        int sourceRootId,
        string? relativePath,
        CancellationToken cancellationToken)
    {
        var root = await database.SourceRoots.AsNoTracking()
            .SingleOrDefaultAsync(item => item.Id == sourceRootId && item.IsEnabled, cancellationToken);
        if (root is null) return null;

        var normalizedRelativePath = NormalizeBrowsePath(relativePath);
        var rootPath = Path.GetFullPath(root.Path);
        var folderPath = ResolvePath(rootPath, normalizedRelativePath);
        if (!Directory.Exists(folderPath) || !IsSafePathWithoutLinks(rootPath, folderPath))
        {
            return null;
        }

        try
        {
            var folders = Directory.EnumerateDirectories(folderPath)
                .Select(path => (Path: path, Attributes: System.IO.File.GetAttributes(path)))
                .Where(entry => (entry.Attributes & FileAttributes.ReparsePoint) == 0)
                .Select(entry => new MusicFolderBrowseEntryResponse(
                    sourceRootId,
                    Path.GetFileName(entry.Path),
                    NormalizeRelativePath(Path.GetRelativePath(rootPath, entry.Path))))
                .OrderBy(folder => folder.Name, StringComparer.OrdinalIgnoreCase)
                .ToArray();
            var files = Directory.EnumerateFiles(folderPath)
                .Select(path => (Path: path, Attributes: System.IO.File.GetAttributes(path)))
                .Where(entry => (entry.Attributes & FileAttributes.ReparsePoint) == 0)
                .Select(entry => new MusicFolderFileResponse(
                    Path.GetFileName(entry.Path),
                    NormalizeRelativePath(Path.GetRelativePath(rootPath, entry.Path))))
                .OrderBy(file => file.Name, StringComparer.OrdinalIgnoreCase)
                .ToArray();

            return new MusicFolderContentsResponse(
                sourceRootId,
                root.Name,
                normalizedRelativePath,
                folders,
                files);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
            throw new InvalidOperationException("The selected music folder could not be read.", exception);
        }
    }

    public Task<ScanResponse> ScanAsync(int rootId, CancellationToken cancellationToken) =>
        ScanScopeAsync(rootId, null, cancellationToken);

    public Task<ScanResponse> ScanFolderAsync(int rootId, string relativePath, CancellationToken cancellationToken) =>
        ScanScopeAsync(rootId, RequireFolderPath(relativePath), cancellationToken);

    private async Task<ScanResponse> ScanScopeAsync(int rootId, string? folderRelativePath, CancellationToken cancellationToken)
    {
        var root = await database.SourceRoots.SingleOrDefaultAsync(item => item.Id == rootId && item.IsEnabled, cancellationToken)
            ?? throw new KeyNotFoundException("The source root was not found.");
        var rootPath = Path.GetFullPath(root.Path);
        if (!Directory.Exists(rootPath) || (System.IO.File.GetAttributes(rootPath) & FileAttributes.ReparsePoint) != 0)
        {
            throw new InvalidOperationException("The configured source folder is unavailable or unsafe.");
        }

        var scanPath = folderRelativePath is null ? rootPath : ResolvePath(rootPath, folderRelativePath);
        if (!Directory.Exists(scanPath) || !IsSafePathWithoutLinks(rootPath, scanPath))
        {
            throw new InvalidOperationException("The selected scan folder is unavailable or unsafe.");
        }

        var foldersQuery = database.Folders.Where(folder => folder.SourceRootId == rootId);
        if (folderRelativePath is not null)
        {
            var prefix = folderRelativePath + "/";
            foldersQuery = foldersQuery.Where(folder => folder.RelativePath == ""
                || folder.RelativePath == folderRelativePath
                || folder.RelativePath.StartsWith(prefix));
        }
        var folders = await foldersQuery.ToListAsync(cancellationToken);
        var foldersByPath = folders.ToDictionary(folder => folder.RelativePath, StringComparer.OrdinalIgnoreCase);
        if (!foldersByPath.ContainsKey(string.Empty))
        {
            var rootFolder = new MusicFolder { SourceRootId = rootId, RelativePath = string.Empty, Name = root.Name };
            database.Folders.Add(rootFolder);
            await database.SaveChangesAsync(cancellationToken);
            foldersByPath.Add(string.Empty, rootFolder);
        }

        var tracksQuery = database.Tracks.Where(track => track.SourceRootId == rootId);
        if (folderRelativePath is not null)
        {
            var prefix = folderRelativePath + "/";
            tracksQuery = tracksQuery.Where(track => track.RelativePath.StartsWith(prefix));
        }
        var tracks = await tracksQuery.ToListAsync(cancellationToken);
        var tracksByPath = tracks.ToDictionary(track => track.RelativePath, StringComparer.OrdinalIgnoreCase);
        foreach (var track in tracks)
        {
            track.IsAvailable = false;
        }

        var discovered = 0;
        var unreadable = 0;
        var importedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        foreach (var filePath in EnumerateFiles(scanPath, cancellationToken))
        {
            cancellationToken.ThrowIfCancellationRequested();
            var relativePath = NormalizeRelativePath(Path.GetRelativePath(rootPath, filePath));
            var relativeFolder = NormalizeRelativePath(Path.GetDirectoryName(Path.GetRelativePath(rootPath, filePath)) ?? string.Empty);
            if (!foldersByPath.TryGetValue(relativeFolder, out var folder))
            {
                folder = new MusicFolder
                {
                    SourceRootId = rootId,
                    RelativePath = relativeFolder,
                    Name = Path.GetFileName(relativeFolder),
                };
                database.Folders.Add(folder);
                await database.SaveChangesAsync(cancellationToken);
                foldersByPath.Add(relativeFolder, folder);
            }

            var fileInfo = new FileInfo(filePath);
            MusicTrack track;
            try
            {
                using var audio = TagLib.File.Create(filePath);
                var tag = audio.Tag;
                track = tracksByPath.TryGetValue(relativePath, out var existing)
                    ? existing
                    : new MusicTrack
                    {
                        SourceRootId = rootId,
                        RelativePath = relativePath,
                        Title = string.Empty,
                        ImportedAtUnixMilliseconds = importedAt,
                    };
                track.FolderId = folder.Id;
                track.Title = string.IsNullOrWhiteSpace(tag.Title) ? Path.GetFileNameWithoutExtension(filePath) : tag.Title.Trim();
                track.Artist = JoinArtistTags(tag.Performers, "Unknown artist");
                track.Album = string.IsNullOrWhiteSpace(tag.Album) ? folder.Name : tag.Album.Trim();
                track.AlbumArtist = JoinArtistTags(tag.AlbumArtists, string.Empty);
                track.Genre = FirstTag(tag.Genres, string.Empty);
                track.GenresJson = JsonSerializer.Serialize(NormalizeGenres(tag.Genres));
                if (track.FileSize != fileInfo.Length ||
                    track.LastWriteTime != new DateTimeOffset(fileInfo.LastWriteTimeUtc, TimeSpan.Zero))
                    track.PredictedGenre = "";
                track.TrackNumber = tag.Track;
                track.DiscNumber = tag.Disc;
                track.Year = tag.Year;
                track.DurationSeconds = Math.Max(0, audio.Properties.Duration.TotalSeconds);
                track.FileSize = fileInfo.Length;
                track.LastWriteTime = new DateTimeOffset(fileInfo.LastWriteTimeUtc, TimeSpan.Zero);
                track.ScannedAt = DateTimeOffset.UtcNow;
                track.IsAvailable = true;
                if (!tracksByPath.ContainsKey(relativePath))
                {
                    database.Tracks.Add(track);
                    tracksByPath.Add(relativePath, track);
                }

                discovered++;
            }
            catch (Exception exception) when (exception is TagLib.CorruptFileException or IOException or UnauthorizedAccessException or ArgumentException)
            {
                unreadable++;
            }
        }

        await database.SaveChangesAsync(cancellationToken);
        return new ScanResponse(rootId, discovered, unreadable);
    }

    public Task<RootMetadataRefreshResponse> RefreshRootMetadataAsync(
        int rootId,
        Action<int, int, string> reportProgress,
        CancellationToken cancellationToken) =>
        RefreshMetadataScopeAsync(rootId, null, reportProgress, cancellationToken);

    public Task<RootMetadataRefreshResponse> RefreshFolderMetadataAsync(
        int rootId,
        string relativePath,
        Action<int, int, string> reportProgress,
        CancellationToken cancellationToken) =>
        RefreshMetadataScopeAsync(rootId, RequireFolderPath(relativePath), reportProgress, cancellationToken);

    private async Task<RootMetadataRefreshResponse> RefreshMetadataScopeAsync(
        int rootId,
        string? relativePath,
        Action<int, int, string> reportProgress,
        CancellationToken cancellationToken)
    {
        var rootExists = await database.SourceRoots.AnyAsync(
            root => root.Id == rootId && root.IsEnabled,
            cancellationToken);
        if (!rootExists)
        {
            throw new KeyNotFoundException("The source root was not found.");
        }

        var tracksQuery = database.Tracks.AsNoTracking()
            .Where(track => track.SourceRootId == rootId && track.IsAvailable);
        if (relativePath is not null)
        {
            var prefix = relativePath + "/";
            tracksQuery = tracksQuery.Where(track => track.RelativePath.StartsWith(prefix));
        }
        var tracks = await tracksQuery
            .Select(track => new { track.Artist, track.AlbumArtist, track.Album })
            .ToListAsync(cancellationToken);

        var artists = tracks
            .SelectMany(track => new[] { track.Artist.Trim(), track.AlbumArtist.Trim() })
            .Where(artist => !string.IsNullOrWhiteSpace(artist))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(artist => artist, StringComparer.OrdinalIgnoreCase)
            .ToArray();

        var albums = new List<(string Artist, string Album)>();
        var albumKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var track in tracks)
        {
            var album = track.Album.Trim();
            var artist = string.IsNullOrWhiteSpace(track.AlbumArtist)
                ? track.Artist.Trim()
                : track.AlbumArtist.Trim();
            if (string.IsNullOrWhiteSpace(artist) || string.IsNullOrWhiteSpace(album)
                || !albumKeys.Add($"{artist}\0{album}"))
            {
                continue;
            }

            albums.Add((artist, album));
        }

        var total = artists.Length + albums.Count;
        var completed = 0;
        var artistImagesUpdated = 0;
        var albumImagesUpdated = 0;
        foreach (var artist in artists)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var result = await RefreshArtistMetadataAsync(artist, cancellationToken);
            if (result.ImageUpdated)
            {
                artistImagesUpdated++;
            }

            completed++;
            reportProgress(completed, total, $"Processed artist {artist}");
        }

        foreach (var album in albums)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var result = await RefreshAlbumMetadataAsync(album.Artist, album.Album, cancellationToken);
            if (result.ImageUpdated)
            {
                albumImagesUpdated++;
            }

            completed++;
            reportProgress(completed, total, $"Processed album {album.Album}");
        }

        return new RootMetadataRefreshResponse(
            rootId,
            artists.Length,
            albums.Count,
            artistImagesUpdated,
            albumImagesUpdated);
    }

    public Task<IReadOnlyList<TrackResponse>> GetTracksAsync(CancellationToken cancellationToken) =>
        browseService.GetTracksAsync(cancellationToken);

    public Task<IReadOnlyList<TrackResponse>> SearchTracksAsync(
        string? query,
        CancellationToken cancellationToken,
        int? folderId = null,
        int? sourceRootId = null,
        string? folderPath = null) =>
        browseService.GetTracksAsync(query, cancellationToken, folderId, sourceRootId, folderPath);

    public Task<PagedResponse<TrackResponse>> GetTracksPageAsync(
        string? query,
        int page,
        int pageSize,
        CancellationToken cancellationToken,
        bool random = false,
        int? folderId = null,
        int? sourceRootId = null,
        string? folderPath = null) =>
        browseService.GetTracksPageAsync(
            query,
            page,
            pageSize,
            cancellationToken,
            random,
            folderId,
            sourceRootId,
            folderPath);

    public Task<PagedResponse<AlbumSummaryResponse>> GetAlbumsPageAsync(
        string? query,
        int page,
        int pageSize,
        CancellationToken cancellationToken,
        bool random = false) =>
        browseService.GetAlbumsPageAsync(query, page, pageSize, cancellationToken, random);

    public async Task<IReadOnlyList<AlbumSummaryResponse>> GetRecentAlbumsAsync(CancellationToken cancellationToken) =>
        (await browseService.GetAlbumsPageAsync(null, 1, 7, cancellationToken, recent: true)).Items;

    public Task<IReadOnlyList<TrackResponse>> GetArtistTracksAsync(
        string artist,
        CancellationToken cancellationToken) =>
        browseService.GetArtistTracksAsync(artist, cancellationToken);

    public Task<ArtistMetadataResponse> GetArtistMetadataAsync(
        string artist,
        CancellationToken cancellationToken) =>
        browseService.GetArtistMetadataAsync(artist, cancellationToken);

    public Task<IReadOnlyList<TrackResponse>> GetAlbumTracksByTrackIdAsync(
        int trackId,
        CancellationToken cancellationToken) =>
        browseService.GetAlbumTracksByTrackIdAsync(trackId, cancellationToken);

    public Task<IReadOnlyList<TrackResponse>> GetAlbumTracksAsync(
        string artist,
        string album,
        CancellationToken cancellationToken) =>
        browseService.GetAlbumTracksAsync(artist, album, cancellationToken);

    public Task<PagedResponse<ArtistSummaryResponse>> GetArtistsPageAsync(
        string? query,
        int page,
        int pageSize,
        CancellationToken cancellationToken,
        bool random = false) =>
        browseService.GetArtistsPageAsync(query, page, pageSize, cancellationToken, random);

    public Task<IReadOnlyList<AlbumResponse>> GetAlbumsAsync(CancellationToken cancellationToken) =>
        browseService.GetAlbumsAsync(cancellationToken);

    public async Task<ResolvedMedia?> ResolveStreamAsync(int trackId, CancellationToken cancellationToken)
    {
        var track = await database.Tracks.AsNoTracking()
            .Include(item => item.SourceRoot)
            .SingleOrDefaultAsync(item => item.Id == trackId && item.IsAvailable && item.SourceRoot != null && item.SourceRoot.IsEnabled, cancellationToken);
        if (track?.SourceRoot is null)
        {
            return null;
        }

        var path = ResolvePath(track.SourceRoot.Path, track.RelativePath);
        if (!System.IO.File.Exists(path) || (System.IO.File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
        {
            return null;
        }

        return new ResolvedMedia(path, GetContentType(path));
    }

    public async Task<CoverImage?> ResolveCoverAsync(
        int trackId,
        CancellationToken cancellationToken,
        CoverImageVariant variant = CoverImageVariant.Track)
    {
        var track = await database.Tracks.AsNoTracking().SingleOrDefaultAsync(item => item.Id == trackId, cancellationToken);
        if (track is not null)
        {
            var albumKey = GetAlbumMetadataKey(
                string.IsNullOrWhiteSpace(track.AlbumArtist) ? track.Artist : track.AlbumArtist,
                track.Album);
            var metadata = await database.AlbumMetadata.AsNoTracking().SingleOrDefaultAsync(item => item.Key == albumKey, cancellationToken);
            var customImage = metadata is null
                ? null
                : metadata.ImageSourceRootId.HasValue
                    ? await ReadLibraryImageAsync(metadata.ImageSourceRootId, metadata.ImageRelativePath, cancellationToken)
                    : await ReadMetadataImageAsync(metadata.ImageFileName, "albums", cancellationToken);
            if (customImage is not null)
            {
                return await imageWebp.ConvertAlbumCoverAsync(customImage.Data, variant, cancellationToken);
            }
        }

        var media = await ResolveStreamAsync(trackId, cancellationToken);
        if (media is null)
        {
            return null;
        }

        var folderCover = await ResolveFolderCoverAsync(Path.GetDirectoryName(media.FullPath)!, cancellationToken);
        if (folderCover is not null)
        {
            return await imageWebp.ConvertAlbumCoverAsync(folderCover.Data, variant, cancellationToken);
        }

        using var audio = TagLib.File.Create(media.FullPath);
        var picture = audio.Tag.Pictures.FirstOrDefault(item => item.Type == PictureType.FrontCover)
            ?? audio.Tag.Pictures.FirstOrDefault();
        return picture is null || picture.Data.Count == 0
            ? null
            : await imageWebp.ConvertAlbumCoverAsync(picture.Data.Data, variant, cancellationToken);
    }

    public async Task<CoverImage?> ResolveArtistImageAsync(
        string key,
        CancellationToken cancellationToken,
        ArtistImageVariant variant = ArtistImageVariant.Page)
    {
        var metadata = await database.ArtistMetadata.AsNoTracking().SingleOrDefaultAsync(item => item.Key == key, cancellationToken);
        var image = metadata is null
            ? null
            : metadata.ImageSourceRootId.HasValue
                ? await ReadLibraryImageAsync(metadata.ImageSourceRootId, metadata.ImageRelativePath, cancellationToken)
                : await ReadMetadataImageAsync(metadata.ImageFileName, "artists", cancellationToken);
        return image is null
            ? null
            : await imageWebp.ConvertArtistImageAsync(image.Data, variant, cancellationToken);
    }

    public async Task<MetadataRefreshResponse> RefreshArtistMetadataAsync(string artist, CancellationToken cancellationToken)
    {
        var name = artist.Trim();
        var result = await musicBrainz.FindArtistAsync(name, cancellationToken);
        return await SaveArtistMetadataAsync(name, result, cancellationToken);
    }

    public async Task<MetadataRefreshResponse> RefreshArtistMetadataAsync(
        string artist,
        string providerId,
        string candidateId,
        CancellationToken cancellationToken)
    {
        var name = artist.Trim();
        var provider = artistProviders?.FirstOrDefault(item =>
            item.Id.Equals(providerId, StringComparison.OrdinalIgnoreCase) && item.IsConfigured)
            ?? throw new ArgumentException("The selected artist provider is unknown or not configured.");
        var detail = await provider.GetArtistAsync(candidateId, cancellationToken);
        if (detail is null)
        {
            var existing = await database.ArtistMetadata.AsNoTracking()
                .SingleOrDefaultAsync(item => item.Key == GetArtistMetadataKey(name), cancellationToken);
            return existing is null
                ? new MetadataRefreshResponse(false, "", "", null, true, DateTimeOffset.UtcNow)
                : new MetadataRefreshResponse(
                    false,
                    existing.MusicBrainzId,
                    existing.Description,
                    GetArtistImageUrl(existing),
                    existing.ImageMissing || string.IsNullOrWhiteSpace(existing.ImageFileName),
                    existing.UpdatedAt);
        }

        var image = detail.Image;
        var imageContentType = detail.ImageContentType;
        var description = detail.Description;
        MusicBrainzResult? linkedMetadata = null;
        if (string.IsNullOrWhiteSpace(description)
            && !provider.Id.Equals("musicbrainz", StringComparison.OrdinalIgnoreCase))
        {
            linkedMetadata = await musicBrainz.FindArtistAsync(detail.Match.Name, cancellationToken);
            if (linkedMetadata is not null)
            {
                description = linkedMetadata.Description;
            }
        }

        var imageProvider = detail.ImageProvider;
        if (image is null && !string.IsNullOrWhiteSpace(detail.ImageUrl) && safeImageFetcher is not null)
        {
            try
            {
                var fetched = await safeImageFetcher.FetchAsync(detail.ImageUrl, cancellationToken);
                image = fetched.Data;
                imageContentType = fetched.ContentType;
                imageProvider = provider.Name;
            }
            catch (ArgumentException exception)
            {
                logger.LogWarning(exception, "Could not retrieve artist artwork from {Provider} for {Artist}.",
                    provider.Name, name);
            }
        }

        if (image is null && linkedMetadata?.Image is not null)
        {
            image = linkedMetadata.Image;
            imageContentType = linkedMetadata.ImageContentType;
            imageProvider = linkedMetadata.ImageProvider;
        }

        var result = new MusicBrainzResult(
            provider.Id.Equals("musicbrainz", StringComparison.OrdinalIgnoreCase) ? detail.Match.Id : "",
            description,
            image,
            imageContentType,
            imageProvider);
        return await SaveArtistMetadataAsync(name, result, cancellationToken);
    }

    private async Task<MetadataRefreshResponse> SaveArtistMetadataAsync(
        string name,
        MusicBrainzResult? result,
        CancellationToken cancellationToken)
    {
        var key = GetArtistMetadataKey(name);
        var metadata = await database.ArtistMetadata.SingleOrDefaultAsync(item => item.Key == key, cancellationToken);
        if (result is null)
        {
            return metadata is null
                ? new MetadataRefreshResponse(false, "", "", null, true, DateTimeOffset.UtcNow)
                : new MetadataRefreshResponse(
                    false,
                    metadata.MusicBrainzId,
                    metadata.Description,
                    GetArtistImageUrl(metadata),
                    metadata.ImageMissing || string.IsNullOrWhiteSpace(metadata.ImageFileName),
                    metadata.UpdatedAt);
        }

        if (metadata is null)
        {
            metadata = new MusicArtistMetadata { Key = key, Artist = name };
            database.ArtistMetadata.Add(metadata);
        }
        var oldImageFileName = metadata.ImageFileName;
        var oldImageRootId = metadata.ImageSourceRootId;
        var oldImageRelativePath = metadata.ImageRelativePath;

        if (!string.IsNullOrWhiteSpace(result.Description))
        {
            metadata.Description = result.Description;
            metadata.DescriptionEdited = false;
        }

        metadata.MusicBrainzId = result.MusicBrainzId;
        metadata.UpdatedAt = DateTimeOffset.UtcNow;
        var imageUpdated = false;
        string? imageProvider = null;
        if (result.Image is not null && result.ImageContentType is not null)
        {
            var destination = await FindArtistImageDestinationAsync(name, cancellationToken);
            if (destination is null)
            {
                logger.LogWarning("No music folder could be found for artist image {Artist}.", name);
            }
            else
            {
                var imageSource = result.ImageProvider is "Discogs" or "Spotify"
                    ? result.ImageProvider
                    : "MusicBrainz";
                var imageFileName = await SaveLookupImageAsync(
                    result.Image,
                    result.ImageContentType,
                    destination,
                    destination.IsArtistDirectory
                        ? $"ArtistCover-{imageSource}"
                        : $"ArtistCover-{SanitizeFileName(name)}-{imageSource}",
                    cancellationToken);
                if (imageFileName is not null)
                {
                    metadata.ImageFileName = imageFileName;
                    metadata.ImageSourceRootId = destination.SourceRootId;
                    metadata.ImageRelativePath = NormalizeRelativePath(Path.Combine(destination.RelativeDirectory, imageFileName));
                    metadata.ImageMissing = false;
                    imageUpdated = true;
                    imageProvider = result.ImageProvider;
                }
            }
        }

        await database.SaveChangesAsync(cancellationToken);
        DeleteReplacedImage(oldImageFileName, oldImageRootId, oldImageRelativePath, metadata.ImageFileName,
            metadata.ImageSourceRootId, metadata.ImageRelativePath, "artists");
        return new MetadataRefreshResponse(
            true,
            metadata.MusicBrainzId,
            metadata.Description,
            GetArtistImageUrl(metadata),
            metadata.ImageMissing || string.IsNullOrWhiteSpace(metadata.ImageFileName),
            metadata.UpdatedAt,
            imageUpdated,
            imageProvider);
    }

    public Task<MetadataRefreshResponse> RefreshAlbumMetadataAsync(
        string artist,
        string album,
        CancellationToken cancellationToken) =>
        RefreshAlbumMetadataInternalAsync(artist, album, null, null, cancellationToken);

    public Task<MetadataRefreshResponse> RefreshAlbumMetadataAsync(
        string artist,
        string album,
        string providerId,
        string candidateId,
        CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(providerId) || string.IsNullOrWhiteSpace(candidateId))
        {
            throw new ArgumentException("Provider and candidate are required.");
        }

        return RefreshAlbumMetadataInternalAsync(artist, album, providerId, candidateId, cancellationToken);
    }

    public async Task<MetadataRefreshPreviewResponse> PreviewAlbumMetadataAsync(
        string artist,
        string album,
        string providerId,
        string candidateId,
        CancellationToken cancellationToken)
    {
        var result = await FindAlbumMetadataFromCandidateAsync(
            artist.Trim(),
            album.Trim(),
            providerId,
            candidateId,
            cancellationToken);
        return result is null
            ? new MetadataRefreshPreviewResponse(false, "", "", null, null)
            : new MetadataRefreshPreviewResponse(
                true,
                result.MusicBrainzId,
                result.Description,
                result.Image is not null && result.ImageContentType is not null
                    ? $"data:{result.ImageContentType};base64,{Convert.ToBase64String(result.Image)}"
                    : null,
                result.ImageProvider);
    }

    private async Task<MetadataRefreshResponse> RefreshAlbumMetadataInternalAsync(
        string artist,
        string album,
        string? selectedProviderId,
        string? candidateId,
        CancellationToken cancellationToken)
    {
        var artistName = artist.Trim();
        var albumName = album.Trim();
        var result = selectedProviderId is null
            ? await FindAlbumMetadataAsync(artistName, albumName, cancellationToken)
            : await FindAlbumMetadataFromCandidateAsync(
                artistName,
                albumName,
                selectedProviderId,
                candidateId!,
                cancellationToken);
        var key = GetAlbumMetadataKey(artistName, albumName);
        var metadata = await database.AlbumMetadata.SingleOrDefaultAsync(item => item.Key == key, cancellationToken);
        if (result is null)
        {
            var existingTrackId = await FindAlbumCoverTrackIdAsync(artistName, albumName, cancellationToken);
            return metadata is null
                ? new MetadataRefreshResponse(false, "", "", existingTrackId is null ? null : GetAlbumImageUrl(existingTrackId.Value), true, DateTimeOffset.UtcNow)
                : new MetadataRefreshResponse(
                    false,
                    metadata.MusicBrainzId,
                    "",
                    existingTrackId is null ? null : GetAlbumImageUrl(existingTrackId.Value, metadata.UpdatedAt),
                    metadata.ImageMissing,
                    metadata.UpdatedAt);
        }

        if (metadata is null)
        {
            metadata = new MusicAlbumMetadata { Key = key, Artist = artistName, Album = albumName };
            database.AlbumMetadata.Add(metadata);
        }
        var oldImageFileName = metadata.ImageFileName;
        var oldImageRootId = metadata.ImageSourceRootId;
        var oldImageRelativePath = metadata.ImageRelativePath;

        metadata.MusicBrainzId = result.MusicBrainzId;
        metadata.UpdatedAt = DateTimeOffset.UtcNow;
        var imageUpdated = false;
        string? imageProvider = null;
        if (result.Image is not null && result.ImageContentType is not null)
        {
            var destination = await FindAlbumImageDestinationAsync(artistName, albumName, cancellationToken);
            if (destination is null)
            {
                logger.LogWarning("No music folder could be found for album image {Album} by {Artist}.", albumName, artistName);
            }
            else
            {
                var imageFileName = await SaveLookupImageAsync(
                    result.Image, result.ImageContentType, destination, "Cover-MusicBrainz", cancellationToken);
                if (imageFileName is not null)
                {
                    metadata.ImageFileName = imageFileName;
                    metadata.ImageSourceRootId = destination.SourceRootId;
                    metadata.ImageRelativePath = NormalizeRelativePath(Path.Combine(destination.RelativeDirectory, imageFileName));
                    metadata.ImageMissing = false;
                    imageUpdated = true;
                    imageProvider = result.ImageProvider;
                }
            }
        }

        await database.SaveChangesAsync(cancellationToken);
        DeleteReplacedImage(oldImageFileName, oldImageRootId, oldImageRelativePath, metadata.ImageFileName,
            metadata.ImageSourceRootId, metadata.ImageRelativePath, "albums");
        var trackId = await FindAlbumCoverTrackIdAsync(artistName, albumName, cancellationToken);
        return new MetadataRefreshResponse(
            true,
            metadata.MusicBrainzId,
            result.Description,
            trackId is null ? null : GetAlbumImageUrl(trackId.Value, metadata.UpdatedAt),
            metadata.ImageMissing,
            metadata.UpdatedAt,
            imageUpdated,
            imageProvider);
    }

    private async Task<MusicBrainzResult?> FindAlbumMetadataAsync(
        string artist,
        string album,
        CancellationToken cancellationToken)
    {
        if (providerSettings is null || albumProviders is null)
        {
            return await musicBrainz.FindAlbumAsync(artist, album, cancellationToken);
        }

        var providerId = await providerSettings.GetDefaultAlbumProviderAsync(cancellationToken);
        if (providerId.Equals("musicbrainz", StringComparison.OrdinalIgnoreCase))
        {
            return await musicBrainz.FindAlbumAsync(artist, album, cancellationToken);
        }

        var provider = albumProviders.FirstOrDefault(item =>
            item.Id.Equals(providerId, StringComparison.OrdinalIgnoreCase) && item.IsConfigured)
            ?? throw new InvalidOperationException($"The configured default provider '{providerId}' is unavailable.");
        var matches = await provider.SearchAsync(artist, album, null, cancellationToken);
        var match = matches
            .OrderByDescending(item => item.Title.Equals(album, StringComparison.OrdinalIgnoreCase))
            .ThenByDescending(item => item.Artist.Equals(artist, StringComparison.OrdinalIgnoreCase))
            .FirstOrDefault();
        return match is null
            ? null
            : await FindAlbumMetadataFromMatchAsync(provider, match, artist, album, cancellationToken);
    }

    private async Task<MusicBrainzResult?> FindAlbumMetadataFromCandidateAsync(
        string artist,
        string album,
        string providerId,
        string candidateId,
        CancellationToken cancellationToken)
    {
        var provider = albumProviders?.FirstOrDefault(item =>
            item.Id.Equals(providerId, StringComparison.OrdinalIgnoreCase) && item.IsConfigured)
            ?? throw new ArgumentException("The selected album provider is unknown or not configured.");
        var detail = await provider.GetAsync(candidateId, cancellationToken);
        return detail is null
            ? null
            : await FindAlbumMetadataFromMatchAsync(provider, detail.Match, artist, album, cancellationToken);
    }

    private async Task<MusicBrainzResult> FindAlbumMetadataFromMatchAsync(
        IAlbumProvider provider,
        AlbumMatchResponse match,
        string artist,
        string album,
        CancellationToken cancellationToken)
    {
        var canonicalArtist = string.IsNullOrWhiteSpace(match.Artist) ? artist : match.Artist;
        var canonicalAlbum = string.IsNullOrWhiteSpace(match.Title) ? album : match.Title;
        var metadata = await musicBrainz.FindAlbumAsync(canonicalArtist, canonicalAlbum, cancellationToken);
        if (metadata?.Image is not null || string.IsNullOrWhiteSpace(match.CoverUrl) || safeImageFetcher is null)
        {
            return metadata ?? new MusicBrainzResult("", "", null, null);
        }

        try
        {
            var image = await safeImageFetcher.FetchAsync(match.CoverUrl, cancellationToken);
            return metadata is null
                ? new MusicBrainzResult("", "", image.Data, image.ContentType, provider.Name)
                : metadata with
                {
                    Image = image.Data,
                    ImageContentType = image.ContentType,
                    ImageProvider = provider.Name,
                };
        }
        catch (ArgumentException exception)
        {
            logger.LogWarning(exception, "Could not retrieve album artwork from {Provider} for {Album} by {Artist}.",
                provider.Name, album, artist);
            return metadata ?? new MusicBrainzResult("", "", null, null);
        }
    }

    public async Task UpdateArtistDescriptionAsync(
        MetadataDescriptionRequest request,
        CancellationToken cancellationToken)
    {
        var key = GetArtistMetadataKey(request.Artist);
        var metadata = await database.ArtistMetadata.SingleOrDefaultAsync(item => item.Key == key, cancellationToken);
        if (metadata is null)
        {
            metadata = new MusicArtistMetadata { Key = key, Artist = request.Artist.Trim() };
            database.ArtistMetadata.Add(metadata);
        }

        metadata.Description = request.Description.Trim();
        metadata.DescriptionEdited = true;
        metadata.UpdatedAt = DateTimeOffset.UtcNow;
        await database.SaveChangesAsync(cancellationToken);
    }

    public async Task UpdateMetadataImageAsync(
        MetadataImageRequest request,
        bool album,
        CancellationToken cancellationToken)
    {
        var contentType = DetectImageContentType(request.Image);
        if (contentType is null || request.Image.Length > MaximumCoverFileSize)
        {
            throw new ArgumentException("The image must be a supported PNG, JPEG, GIF, or WebP file under 10 MB.");
        }

        var webp = await imageWebp.ConvertAsync(request.Image, contentType, cancellationToken);
        var key = album ? GetAlbumMetadataKey(request.Artist, request.Album) : GetArtistMetadataKey(request.Artist);
        var extension = contentType switch
        {
            "image/png" => ".png",
            "image/jpeg" => ".jpg",
            "image/gif" => ".gif",
            "image/webp" => ".webp",
            _ => throw new ArgumentException("The image format is not supported."),
        };
        var newFileName = $"{key}-{Guid.NewGuid():N}{extension}";
        var directory = Path.Combine(GetMetadataDirectory(), album ? "albums" : "artists");
        Directory.CreateDirectory(directory);
        var imagePath = Path.Combine(directory, newFileName);
        var webpPath = Path.ChangeExtension(imagePath, ".webp");

        string? oldFileName;
        int? oldImageRootId;
        string? oldImageRelativePath;
        try
        {
            await System.IO.File.WriteAllBytesAsync(imagePath, request.Image, cancellationToken);
            if (!string.Equals(imagePath, webpPath, StringComparison.OrdinalIgnoreCase))
            {
                await System.IO.File.WriteAllBytesAsync(webpPath, webp.Data, cancellationToken);
            }
            if (album)
            {
                var metadata = await database.AlbumMetadata.SingleOrDefaultAsync(item => item.Key == key, cancellationToken);
                if (metadata is null)
                {
                    metadata = new MusicAlbumMetadata { Key = key, Artist = request.Artist.Trim(), Album = request.Album.Trim() };
                    database.AlbumMetadata.Add(metadata);
                }

                oldFileName = metadata.ImageFileName;
                oldImageRootId = metadata.ImageSourceRootId;
                oldImageRelativePath = metadata.ImageRelativePath;
                metadata.ImageFileName = newFileName;
                metadata.ImageSourceRootId = null;
                metadata.ImageRelativePath = null;
                metadata.ImageMissing = false;
                metadata.UpdatedAt = DateTimeOffset.UtcNow;
            }
            else
            {
                var metadata = await database.ArtistMetadata.SingleOrDefaultAsync(item => item.Key == key, cancellationToken);
                if (metadata is null)
                {
                    metadata = new MusicArtistMetadata { Key = key, Artist = request.Artist.Trim() };
                    database.ArtistMetadata.Add(metadata);
                }

                oldFileName = metadata.ImageFileName;
                oldImageRootId = metadata.ImageSourceRootId;
                oldImageRelativePath = metadata.ImageRelativePath;
                metadata.ImageFileName = newFileName;
                metadata.ImageSourceRootId = null;
                metadata.ImageRelativePath = null;
                metadata.ImageMissing = false;
                metadata.UpdatedAt = DateTimeOffset.UtcNow;
            }

            await database.SaveChangesAsync(cancellationToken);
        }
        catch
        {
            if (System.IO.File.Exists(imagePath)) System.IO.File.Delete(imagePath);
            if (System.IO.File.Exists(webpPath)) System.IO.File.Delete(webpPath);
            throw;
        }

        DeleteReplacedImage(oldFileName, oldImageRootId, oldImageRelativePath, newFileName, null, null, album ? "albums" : "artists");
    }

    private async Task<string?> SaveLookupImageAsync(
        byte[] image,
        string contentType,
        MetadataImageDestination destination,
        string baseName,
        CancellationToken cancellationToken)
    {
        var validatedType = DetectImageContentType(image);
        if (validatedType is null || validatedType != contentType || image.Length > MaximumCoverFileSize)
        {
            logger.LogWarning("Rejected an invalid image returned by metadata lookup for {FileName}.", baseName);
            return null;
        }
        if (!IsSafePathWithoutLinks(destination.RootPath, destination.DirectoryPath))
        {
            throw new InvalidOperationException("The music folder selected for an image is no longer safe.");
        }

        var extension = validatedType switch
        {
            "image/png" => ".png",
            "image/jpeg" => ".jpg",
            "image/gif" => ".gif",
            "image/webp" => ".webp",
            _ => throw new InvalidOperationException("Unsupported metadata image type."),
        };
        var fileName = $"{baseName}{extension}";
        var path = Path.Combine(destination.DirectoryPath, fileName);
        var temporaryPath = Path.Combine(destination.DirectoryPath, $".{fileName}.{Guid.NewGuid():N}.tmp");
        await System.IO.File.WriteAllBytesAsync(temporaryPath, image, cancellationToken);
        try
        {
            System.IO.File.Move(temporaryPath, path, overwrite: true);
        }
        catch
        {
            if (System.IO.File.Exists(temporaryPath)) System.IO.File.Delete(temporaryPath);
            throw;
        }

        return fileName;
    }

    private async Task<MetadataImageDestination?> FindAlbumImageDestinationAsync(
        string artist,
        string album,
        CancellationToken cancellationToken)
    {
        var normalizedArtist = artist.Trim().ToUpperInvariant();
        var normalizedAlbum = album.Trim().ToUpperInvariant();
        var tracks = await database.Tracks.AsNoTracking()
            .Include(track => track.SourceRoot)
            .Include(track => track.Folder)
            .Where(track => track.IsAvailable
                && track.SourceRoot != null
                && track.SourceRoot.IsEnabled
                && track.Album.Trim().ToUpper() == normalizedAlbum
                && (string.IsNullOrWhiteSpace(track.AlbumArtist) ? track.Artist : track.AlbumArtist).Trim().ToUpper() == normalizedArtist)
            .OrderBy(track => track.Id)
            .ToListAsync(cancellationToken);
        foreach (var track in tracks)
        {
            if (track.SourceRoot is null || track.Folder is null) continue;
            var destination = TryGetImageDestination(track.SourceRoot, track.Folder.RelativePath);
            if (destination is not null) return destination;
        }

        return null;
    }

    private async Task<MetadataImageDestination?> FindArtistImageDestinationAsync(
        string artist,
        CancellationToken cancellationToken)
    {
        var normalizedArtist = artist.Trim().ToUpperInvariant();
        var artistFolders = await database.Folders.AsNoTracking()
            .Include(folder => folder.SourceRoot)
            .Where(folder => folder.SourceRoot != null && folder.SourceRoot.IsEnabled
                && folder.Name.Trim().ToUpper() == normalizedArtist)
            .OrderBy(folder => folder.Id)
            .ToListAsync(cancellationToken);
        foreach (var folder in artistFolders)
        {
            if (folder.SourceRoot is null) continue;
            var destination = TryGetImageDestination(folder.SourceRoot, folder.RelativePath, isArtistDirectory: true);
            if (destination is not null) return destination;
        }

        var tracks = await database.Tracks.AsNoTracking()
            .Include(track => track.SourceRoot)
            .Include(track => track.Folder)
            .Where(track => track.IsAvailable
                && track.SourceRoot != null
                && track.SourceRoot.IsEnabled
                && (track.Artist.Trim().ToUpper() == normalizedArtist
                    || track.AlbumArtist.Trim().ToUpper() == normalizedArtist))
            .OrderBy(track => track.Id)
            .ToListAsync(cancellationToken);
        foreach (var track in tracks)
        {
            if (track.SourceRoot is null || track.Folder is null) continue;
            var trackDirectory = ResolvePath(track.SourceRoot.Path, track.Folder.RelativePath);
            for (var directory = new DirectoryInfo(trackDirectory);
                 directory.Exists && IsWithin(directory.FullName, track.SourceRoot.Path);
                 directory = directory.Parent!)
            {
                if (string.Equals(directory.Name, artist.Trim(), StringComparison.OrdinalIgnoreCase))
                {
                    var artistDirectory = Path.GetRelativePath(track.SourceRoot.Path, directory.FullName);
                    var artistDestination = TryGetImageDestination(track.SourceRoot, artistDirectory, isArtistDirectory: true);
                    if (artistDestination is not null) return artistDestination;
                    break;
                }

                if (directory.Parent is null) break;
            }

            var destination = TryGetImageDestination(track.SourceRoot, track.Folder.RelativePath);
            if (destination is not null) return destination;
        }

        return null;
    }

    private MetadataImageDestination? TryGetImageDestination(
        MusicSourceRoot root,
        string relativeDirectory,
        bool isArtistDirectory = false)
    {
        try
        {
            var directory = ResolvePath(root.Path, relativeDirectory);
            if (!Directory.Exists(directory) || (System.IO.File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0)
            {
                return null;
            }

            return new MetadataImageDestination(root.Id, root.Path, relativeDirectory, directory, isArtistDirectory);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or InvalidOperationException)
        {
            logger.LogWarning(exception, "Could not use music folder {RelativeDirectory} for metadata image storage.", relativeDirectory);
            return null;
        }
    }

    private async Task<CoverImage?> ReadMetadataImageAsync(
        string? fileName,
        string category,
        CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(fileName) || Path.GetFileName(fileName) != fileName)
        {
            return null;
        }

        var path = Path.Combine(GetMetadataDirectory(), category, fileName);
        try
        {
            if (!System.IO.File.Exists(path) || (System.IO.File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            {
                return null;
            }

            var info = new FileInfo(path);
            if (info.Length is <= 0 or > MaximumCoverFileSize) return null;
            var data = await System.IO.File.ReadAllBytesAsync(path, cancellationToken);
            var contentType = DetectImageContentType(data);
            return contentType is null ? null : new CoverImage(data, contentType);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
            logger.LogWarning(exception, "Could not read metadata image {ImageFileName}.", fileName);
            return null;
        }
    }

    private async Task<CoverImage?> ReadLibraryImageAsync(
        int? sourceRootId,
        string? relativePath,
        CancellationToken cancellationToken)
    {
        if (!sourceRootId.HasValue || string.IsNullOrWhiteSpace(relativePath)) return null;
        var root = await database.SourceRoots.AsNoTracking()
            .SingleOrDefaultAsync(item => item.Id == sourceRootId.Value && item.IsEnabled, cancellationToken);
        if (root is null) return null;

        try
        {
            var path = ResolvePath(root.Path, relativePath);
            if (!IsSafePathWithoutLinks(root.Path, path)) return null;
            var info = new FileInfo(path);
            if (!info.Exists || info.Length is <= 0 or > MaximumCoverFileSize) return null;
            var data = await System.IO.File.ReadAllBytesAsync(path, cancellationToken);
            var contentType = DetectImageContentType(data);
            return contentType is null ? null : new CoverImage(data, contentType);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or InvalidOperationException)
        {
            logger.LogWarning(exception, "Could not read stored library image {RelativePath}.", relativePath);
            return null;
        }
    }

    internal static bool IsSafePathWithoutLinks(string rootPath, string fullPath)
    {
        if (!Directory.Exists(rootPath)
            || (System.IO.File.GetAttributes(rootPath) & FileAttributes.ReparsePoint) != 0)
        {
            return false;
        }

        var relative = Path.GetRelativePath(rootPath, fullPath);
        var current = Path.GetFullPath(rootPath);
        foreach (var segment in relative.Split(
                     [Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar],
                     StringSplitOptions.RemoveEmptyEntries))
        {
            current = Path.Combine(current, segment);
            if ((System.IO.File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0) return false;
        }

        return true;
    }

    private void DeleteMetadataImage(string? fileName, string category)
    {
        if (string.IsNullOrWhiteSpace(fileName) || Path.GetFileName(fileName) != fileName) return;
        var path = Path.Combine(GetMetadataDirectory(), category, fileName);
        try
        {
            if (System.IO.File.Exists(path)) System.IO.File.Delete(path);
            var webpPath = Path.ChangeExtension(path, ".webp");
            if (!string.Equals(path, webpPath, StringComparison.OrdinalIgnoreCase) &&
                System.IO.File.Exists(webpPath))
            {
                System.IO.File.Delete(webpPath);
            }
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
            logger.LogWarning(exception, "Could not remove replaced metadata image {ImageFileName}.", fileName);
        }
    }

    private void DeleteReplacedImage(
        string? oldFileName,
        int? oldSourceRootId,
        string? oldRelativePath,
        string? newFileName,
        int? newSourceRootId,
        string? newRelativePath,
        string category)
    {
        var sameLocation = oldSourceRootId.HasValue
            ? oldSourceRootId == newSourceRootId
                && string.Equals(oldRelativePath, newRelativePath, StringComparison.OrdinalIgnoreCase)
            : !newSourceRootId.HasValue && string.Equals(oldFileName, newFileName, StringComparison.Ordinal);
        if (string.IsNullOrWhiteSpace(oldFileName)
            || sameLocation)
        {
            return;
        }

        if (oldSourceRootId is null)
        {
            DeleteMetadataImage(oldFileName, category);
            return;
        }

        if (string.IsNullOrWhiteSpace(oldRelativePath)) return;
        var rootPath = database.SourceRoots.AsNoTracking()
            .Where(root => root.Id == oldSourceRootId.Value)
            .Select(root => root.Path)
            .FirstOrDefault();
        if (rootPath is null) return;

        try
        {
            var path = ResolvePath(rootPath, oldRelativePath);
            if (IsSafePathWithoutLinks(rootPath, path) && System.IO.File.Exists(path))
            {
                System.IO.File.Delete(path);
            }
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or InvalidOperationException)
        {
            logger.LogWarning(exception, "Could not remove replaced library image {RelativePath}.", oldRelativePath);
        }
    }

    private static string? GetArtistImageUrl(MusicArtistMetadata metadata) =>
        !metadata.ImageMissing && !string.IsNullOrWhiteSpace(metadata.ImageFileName)
            ? $"/api/library/artists/{metadata.Key}/image?format=webp&variant=page&v={metadata.UpdatedAt.ToUnixTimeMilliseconds()}"
            : null;

    private static string GetAlbumImageUrl(int trackId, DateTimeOffset? updatedAt = null) =>
        $"/api/library/tracks/{trackId}/cover?format=webp&variant=album{(updatedAt.HasValue ? $"&v={updatedAt.Value.ToUnixTimeMilliseconds()}" : "")}";

    private Task<int?> FindAlbumCoverTrackIdAsync(
        string artist,
        string album,
        CancellationToken cancellationToken)
    {
        var normalizedArtist = artist.Trim().ToUpperInvariant();
        var normalizedAlbum = album.Trim().ToUpperInvariant();
        return database.Tracks.AsNoTracking()
            .Where(track => track.IsAvailable
                && track.SourceRoot != null
                && track.SourceRoot.IsEnabled
                && track.Album.Trim().ToUpper() == normalizedAlbum
                && (string.IsNullOrWhiteSpace(track.AlbumArtist) ? track.Artist : track.AlbumArtist).Trim().ToUpper() == normalizedArtist)
            .OrderBy(track => track.Id)
            .Select(track => (int?)track.Id)
            .FirstOrDefaultAsync(cancellationToken);
    }

    private static async Task<CoverImage?> ResolveFolderCoverAsync(string directoryPath, CancellationToken cancellationToken)
    {
        foreach (var fileName in CoverFileNames)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var path = Path.Combine(directoryPath, fileName);
            try
            {
                if (!System.IO.File.Exists(path)
                    || (System.IO.File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                {
                    continue;
                }

                var fileInfo = new FileInfo(path);
                if (fileInfo.Length is <= 0 or > MaximumCoverFileSize)
                {
                    continue;
                }

                var data = await System.IO.File.ReadAllBytesAsync(path, cancellationToken);
                var contentType = DetectImageContentType(data);
                if (contentType is not null)
                {
                    return new CoverImage(data, contentType);
                }
            }
            catch (IOException)
            {
            }
            catch (UnauthorizedAccessException)
            {
            }
        }

        return null;
    }

    public Task<BatchMutationResponse> UpdateMetadataAsync(
        int[] trackIds,
        MusicMetadataPatch changes,
        CancellationToken cancellationToken) =>
        ApplyToTracksAsync(trackIds, (track, path) => WriteTagsAsync(track, path, changes, null, cancellationToken), cancellationToken);

    public Task<BatchMutationResponse> UpdateCoverAsync(
        int[] trackIds,
        byte[] image,
        CancellationToken cancellationToken)
    {
        var contentType = DetectImageContentType(image);
        if (contentType is null || image.Length > 10 * 1024 * 1024)
        {
            throw new ArgumentException("Cover art must be a supported image smaller than 10 MB.");
        }

        return ApplyToTracksAsync(trackIds, (track, path) => WriteTagsAsync(track, path, new MusicMetadataPatch(), new CoverImage(image, contentType), cancellationToken), cancellationToken);
    }

    public async Task<BatchMutationResponse> MoveTracksAsync(int[] trackIds, int destinationFolderId, CancellationToken cancellationToken)
    {
        var destinationFolder = await database.Folders.Include(folder => folder.SourceRoot)
            .SingleOrDefaultAsync(folder => folder.Id == destinationFolderId && folder.SourceRoot != null && folder.SourceRoot.IsEnabled, cancellationToken);
        if (destinationFolder?.SourceRoot is null)
        {
            throw new KeyNotFoundException("The destination folder was not found.");
        }

        var results = new List<TrackMutationResult>();
        foreach (var trackId in trackIds.Distinct())
        {
            cancellationToken.ThrowIfCancellationRequested();
            var track = await database.Tracks.Include(item => item.SourceRoot)
                .SingleOrDefaultAsync(item => item.Id == trackId && item.IsAvailable, cancellationToken);
            if (track?.SourceRoot is null)
            {
                results.Add(new TrackMutationResult(trackId, false, "Track was not found."));
                continue;
            }

            var sourcePath = ResolvePath(track.SourceRoot.Path, track.RelativePath);
            var destinationDirectory = ResolvePath(destinationFolder.SourceRoot.Path, destinationFolder.RelativePath);
            if (!System.IO.File.Exists(sourcePath)
                || !Directory.Exists(destinationDirectory)
                || (System.IO.File.GetAttributes(sourcePath) & FileAttributes.ReparsePoint) != 0)
            {
                results.Add(new TrackMutationResult(trackId, false, "The source or destination is unavailable."));
                continue;
            }

            var originalRootId = track.SourceRootId;
            var originalFolderId = track.FolderId;
            var originalRelativePath = track.RelativePath;
            var destinationPath = GetAvailableDestination(destinationDirectory, Path.GetFileName(sourcePath));
            var relativeDestination = NormalizeRelativePath(Path.GetRelativePath(destinationFolder.SourceRoot.Path, destinationPath));
            var temporaryPath = destinationPath + $".moving-{Guid.NewGuid():N}";
            var sourceBackupPath = sourcePath + $".moving-{Guid.NewGuid():N}";
            var sourceQuarantined = false;
            var destinationCreated = false;
            var catalogCommitted = false;
            try
            {
                await using (var source = System.IO.File.OpenRead(sourcePath))
                await using (var destination = System.IO.File.Create(temporaryPath))
                {
                    await source.CopyToAsync(destination, cancellationToken);
                }

                if (new FileInfo(sourcePath).Length != new FileInfo(temporaryPath).Length)
                {
                    throw new IOException("The copied file did not pass size verification.");
                }

                System.IO.File.Move(temporaryPath, destinationPath);
                destinationCreated = true;
                System.IO.File.Move(sourcePath, sourceBackupPath);
                sourceQuarantined = true;
                await using var transaction = await database.Database.BeginTransactionAsync(cancellationToken);
                track.SourceRootId = destinationFolder.SourceRootId;
                track.FolderId = destinationFolder.Id;
                track.RelativePath = relativeDestination;
                track.FileSize = new FileInfo(destinationPath).Length;
                track.LastWriteTime = new DateTimeOffset(System.IO.File.GetLastWriteTimeUtc(destinationPath), TimeSpan.Zero);
                track.ScannedAt = DateTimeOffset.UtcNow;
                await database.SaveChangesAsync(cancellationToken);
                await transaction.CommitAsync(cancellationToken);
                catalogCommitted = true;

                var message = "Moved successfully.";
                try
                {
                    System.IO.File.Delete(sourceBackupPath);
                    sourceQuarantined = false;
                }
                catch (IOException)
                {
                    message = "Moved successfully; a source recovery copy remains outside the library scan.";
                }
                catch (UnauthorizedAccessException)
                {
                    message = "Moved successfully; a source recovery copy remains outside the library scan.";
                }

                results.Add(new TrackMutationResult(trackId, true, message));
            }
            catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or DbUpdateException or System.Data.Common.DbException or OperationCanceledException)
            {
                var catalogStateKnown = catalogCommitted;
                var catalogPointsToDestination = catalogCommitted;
                if (!catalogStateKnown)
                {
                    try
                    {
                        await database.Entry(track).ReloadAsync(CancellationToken.None);
                        catalogStateKnown = true;
                        catalogPointsToDestination = track.SourceRootId == destinationFolder.SourceRootId
                            && track.RelativePath == relativeDestination;
                    }
                    catch (Exception reloadException) when (reloadException is InvalidOperationException or DbUpdateException or System.Data.Common.DbException)
                    {
                        catalogStateKnown = false;
                    }
                }

                if (catalogPointsToDestination)
                {
                    try
                    {
                        if (System.IO.File.Exists(sourceBackupPath))
                        {
                            System.IO.File.Delete(sourceBackupPath);
                        }

                        sourceQuarantined = false;
                    }
                    catch (IOException)
                    {
                    }
                    catch (UnauthorizedAccessException)
                    {
                    }

                    results.Add(new TrackMutationResult(trackId, true, "Moved successfully; a source recovery copy may remain outside the library scan."));
                }
                else if (catalogStateKnown)
                {
                    track.SourceRootId = originalRootId;
                    track.FolderId = originalFolderId;
                    track.RelativePath = originalRelativePath;
                    var sourceRestored = !sourceQuarantined;
                    if (sourceQuarantined && System.IO.File.Exists(sourceBackupPath) && !System.IO.File.Exists(sourcePath))
                    {
                        try
                        {
                            System.IO.File.Move(sourceBackupPath, sourcePath);
                            sourceQuarantined = false;
                            sourceRestored = true;
                        }
                        catch (IOException)
                        {
                            sourceRestored = false;
                        }
                        catch (UnauthorizedAccessException)
                        {
                            sourceRestored = false;
                        }
                    }

                    var destinationRemoved = !destinationCreated || !System.IO.File.Exists(destinationPath);
                    if (sourceRestored && destinationCreated && System.IO.File.Exists(destinationPath))
                    {
                        try
                        {
                            System.IO.File.Delete(destinationPath);
                            destinationRemoved = true;
                        }
                        catch (IOException)
                        {
                        }
                        catch (UnauthorizedAccessException)
                        {
                        }
                    }

                    var recovered = sourceRestored && destinationRemoved;
                    results.Add(new TrackMutationResult(trackId, false, recovered
                        ? "Move failed; the original file was restored."
                        : "Move failed; keep the source recovery copy and destination for manual recovery."));
                }
                else
                {
                    results.Add(new TrackMutationResult(trackId, false, "Move outcome is uncertain; the destination and source recovery copy were retained."));
                }

                if (exception is OperationCanceledException)
                {
                    throw;
                }
            }
            finally
            {
                if (System.IO.File.Exists(temporaryPath))
                {
                    try
                    {
                        System.IO.File.Delete(temporaryPath);
                    }
                    catch (IOException)
                    {
                    }
                    catch (UnauthorizedAccessException)
                    {
                    }
                }
            }
        }

        return new BatchMutationResponse(results);
    }

    private async Task<BatchMutationResponse> ApplyToTracksAsync(
        int[] trackIds,
        Func<MusicTrack, string, Task> apply,
        CancellationToken cancellationToken)
    {
        var results = new List<TrackMutationResult>();
        foreach (var trackId in trackIds.Distinct())
        {
            cancellationToken.ThrowIfCancellationRequested();
            var track = await database.Tracks.Include(item => item.SourceRoot)
                .SingleOrDefaultAsync(item => item.Id == trackId && item.IsAvailable, cancellationToken);
            if (track?.SourceRoot is null)
            {
                results.Add(new TrackMutationResult(trackId, false, "Track was not found."));
                continue;
            }

            var path = ResolvePath(track.SourceRoot.Path, track.RelativePath);
            try
            {
                await apply(track, path);
                results.Add(new TrackMutationResult(trackId, true, "Updated successfully."));
            }
            catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or TagLib.UnsupportedFormatException or TagLib.CorruptFileException or ArgumentException)
            {
                results.Add(new TrackMutationResult(trackId, false, "This file could not be updated; its previous contents were kept."));
            }
        }

        return new BatchMutationResponse(results);
    }

    private async Task WriteTagsAsync(MusicTrack track, string path, MusicMetadataPatch changes, CoverImage? cover, CancellationToken cancellationToken)
    {
        if (!System.IO.File.Exists(path) || (System.IO.File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
        {
            throw new FileNotFoundException("The catalog file is unavailable.");
        }

        var extension = Path.GetExtension(path);
        var directory = Path.GetDirectoryName(path) ?? throw new IOException("The track folder is unavailable.");
        var temporaryPath = Path.Combine(directory, $"{Path.GetFileNameWithoutExtension(path)}.tag-{Guid.NewGuid():N}{extension}");
        var backupPath = temporaryPath + ".bak";
        System.IO.File.Copy(path, temporaryPath);
        try
        {
            using (var audio = TagLib.File.Create(temporaryPath))
            {
                var tag = audio.Tag;
                if (changes.Title is not null) tag.Title = changes.Title.Trim();
                if (changes.Artist is not null) tag.Performers = ToTagValues(changes.Artist);
                if (changes.Album is not null) tag.Album = changes.Album.Trim();
                if (changes.AlbumArtist is not null) tag.AlbumArtists = ToTagValues(changes.AlbumArtist);
                if (changes.Genre is not null) tag.Genres = ToTagValues(changes.Genre);
                if (changes.TrackNumber.HasValue) tag.Track = changes.TrackNumber.Value;
                if (changes.DiscNumber.HasValue) tag.Disc = changes.DiscNumber.Value;
                if (changes.Year.HasValue) tag.Year = changes.Year.Value;
                if (cover is not null)
                {
                    tag.Pictures = [new Picture(new ByteVector(cover.Data)) { MimeType = cover.ContentType, Type = PictureType.FrontCover }];
                }

                audio.Save();
            }

            ApplyDatabaseTags(track, changes);
            await using var transaction = await database.Database.BeginTransactionAsync(cancellationToken);
            await database.SaveChangesAsync(cancellationToken);
            System.IO.File.Replace(temporaryPath, path, backupPath, ignoreMetadataErrors: true);
            await transaction.CommitAsync(cancellationToken);
            System.IO.File.Delete(backupPath);
        }
        catch
        {
            if (System.IO.File.Exists(backupPath))
            {
                System.IO.File.Copy(backupPath, path, overwrite: true);
            }

            if (System.IO.File.Exists(temporaryPath))
            {
                System.IO.File.Delete(temporaryPath);
            }

            if (System.IO.File.Exists(backupPath))
            {
                System.IO.File.Delete(backupPath);
            }

            throw;
        }
    }

    private static void ApplyDatabaseTags(MusicTrack track, MusicMetadataPatch changes)
    {
        if (changes.Title is not null) track.Title = changes.Title.Trim();
        if (changes.Artist is not null) track.Artist = string.IsNullOrWhiteSpace(changes.Artist) ? "Unknown artist" : changes.Artist.Trim();
        if (changes.Album is not null) track.Album = string.IsNullOrWhiteSpace(changes.Album) ? "Unknown album" : changes.Album.Trim();
        if (changes.AlbumArtist is not null) track.AlbumArtist = changes.AlbumArtist.Trim();
        if (changes.Genre is not null)
        {
            track.Genre = changes.Genre.Trim();
            track.GenresJson = JsonSerializer.Serialize(NormalizeGenres([changes.Genre]));
        }
        if (changes.TrackNumber.HasValue) track.TrackNumber = changes.TrackNumber.Value;
        if (changes.DiscNumber.HasValue) track.DiscNumber = changes.DiscNumber.Value;
        if (changes.Year.HasValue) track.Year = changes.Year.Value;
    }

    private static string[] ToTagValues(string value) =>
        string.IsNullOrWhiteSpace(value) ? [] : [value.Trim()];

    private static string? DetectImageContentType(byte[] data)
    {
        if (data.Length >= 8 && data.AsSpan(0, 8).SequenceEqual(new byte[] { 137, 80, 78, 71, 13, 10, 26, 10 })) return "image/png";
        if (data.Length >= 3 && data[0] == 0xff && data[1] == 0xd8 && data[2] == 0xff) return "image/jpeg";
        if (data.Length >= 6 && (System.Text.Encoding.ASCII.GetString(data, 0, 6) is "GIF87a" or "GIF89a")) return "image/gif";
        if (data.Length >= 12 && System.Text.Encoding.ASCII.GetString(data, 0, 4) == "RIFF" && System.Text.Encoding.ASCII.GetString(data, 8, 4) == "WEBP") return "image/webp";
        return null;
    }

    private static string GetAvailableDestination(string directory, string fileName)
    {
        var candidate = Path.Combine(directory, fileName);
        if (!System.IO.File.Exists(candidate)) return candidate;
        var stem = Path.GetFileNameWithoutExtension(fileName);
        var extension = Path.GetExtension(fileName);
        for (var suffix = 2; ; suffix++)
        {
            candidate = Path.Combine(directory, $"{stem} ({suffix}){extension}");
            if (!System.IO.File.Exists(candidate)) return candidate;
        }
    }

    private IEnumerable<string> EnumerateFiles(string rootPath, CancellationToken cancellationToken)
    {
        var pending = new Stack<string>();
        pending.Push(rootPath);
        while (pending.TryPop(out var directory))
        {
            cancellationToken.ThrowIfCancellationRequested();
            IEnumerable<string> entries;
            try
            {
                entries = Directory.EnumerateFileSystemEntries(directory).ToArray();
            }
            catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
            {
                continue;
            }

            foreach (var entry in entries)
            {
                cancellationToken.ThrowIfCancellationRequested();
                FileAttributes attributes;
                try
                {
                    attributes = System.IO.File.GetAttributes(entry);
                }
                catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
                {
                    continue;
                }

                if ((attributes & FileAttributes.ReparsePoint) != 0)
                {
                    continue;
                }

                if ((attributes & FileAttributes.Directory) != 0)
                {
                    pending.Push(entry);
                }
                else if (SupportedExtensions.Contains(Path.GetExtension(entry)))
                {
                    yield return entry;
                }
            }
        }
    }

    private void EnsureOutsideWebRoot(string sourcePath)
    {
        var webRoot = environment.WebRootPath;
        if (string.IsNullOrWhiteSpace(webRoot))
        {
            return;
        }

        var normalizedWebRoot = Path.TrimEndingDirectorySeparator(Path.GetFullPath(webRoot));
        var normalizedSource = Path.TrimEndingDirectorySeparator(Path.GetFullPath(sourcePath));
        if (IsWithin(normalizedSource, normalizedWebRoot) || IsWithin(normalizedWebRoot, normalizedSource))
        {
            throw new ArgumentException("Music roots cannot overlap the web document root.");
        }
    }

    private static bool IsWithin(string path, string root)
    {
        var prefix = root.EndsWith(Path.DirectorySeparatorChar) ? root : root + Path.DirectorySeparatorChar;
        return path.Equals(root, StringComparison.OrdinalIgnoreCase)
            || path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
    }

    private static string ResolvePath(string rootPath, string relativePath)
    {
        var root = Path.GetFullPath(rootPath);
        var fullPath = Path.GetFullPath(Path.Combine(root, relativePath.Replace('/', Path.DirectorySeparatorChar)));
        if (!IsWithin(fullPath, root))
        {
            throw new InvalidOperationException("The catalog path escapes its configured source root.");
        }

        return fullPath;
    }

    private static string NormalizeRelativePath(string path) =>
        path == "." ? string.Empty : path.Replace(Path.DirectorySeparatorChar, '/').Replace(Path.AltDirectorySeparatorChar, '/');

    private static string NormalizeBrowsePath(string? relativePath)
    {
        if (string.IsNullOrEmpty(relativePath)) return string.Empty;
        if (relativePath.Length > 2048 || Path.IsPathRooted(relativePath))
        {
            throw new ArgumentException("The folder path must be relative to a configured music source.");
        }

        var normalizedPath = relativePath.Replace('\\', '/').Trim('/');
        if (normalizedPath.Split('/').Any(segment => segment is "" or "." or ".."))
        {
            throw new ArgumentException("The folder path contains an invalid segment.");
        }

        return normalizedPath;
    }

    private static string RequireFolderPath(string relativePath)
    {
        var normalized = NormalizeBrowsePath(relativePath);
        if (string.IsNullOrEmpty(normalized))
        {
            throw new ArgumentException("A non-empty folder path is required.");
        }

        return normalized;
    }

    private static string FirstTag(string[]? tags, string fallback) =>
        tags?.FirstOrDefault(value => !string.IsNullOrWhiteSpace(value))?.Trim() ?? fallback;

    private static string[] NormalizeGenres(IEnumerable<string>? genres) =>
        genres?.Where(value => !string.IsNullOrWhiteSpace(value))
            .Select(value => value.Trim())
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToArray() ?? [];

    private static string JoinArtistTags(string[]? tags, string fallback)
    {
        var values = tags?.Where(value => !string.IsNullOrWhiteSpace(value))
            .Select(value => value.Trim())
            .ToArray();
        return values is { Length: > 0 } ? string.Join("/", values) : fallback;
    }

    private static string GetContentType(string path) => Path.GetExtension(path).ToLowerInvariant() switch
    {
        ".mp3" => "audio/mpeg",
        ".flac" => "audio/flac",
        ".wav" => "audio/wav",
        _ => "application/octet-stream",
    };

    private static string GetArtistMetadataKey(string artist) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes($"artist\0{artist.Trim().ToUpperInvariant()}")));

    private static string GetAlbumMetadataKey(string artist, string album) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(
            $"album\0{artist.Trim().ToUpperInvariant()}\0{album.Trim().ToUpperInvariant()}")));

    private static string GetMetadataDirectory() =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Afterhours", "metadata");

    private static string SanitizeFileName(string value)
    {
        var invalidCharacters = Path.GetInvalidFileNameChars().Concat("<>:\"/\\|?*".ToCharArray()).ToHashSet();
        var safeName = new string(value.Trim().Select(character =>
            char.IsControl(character) || invalidCharacters.Contains(character) ? '_' : character).ToArray()).TrimEnd('.', ' ');
        if (safeName.Length > 80) safeName = safeName[..80];
        return string.IsNullOrWhiteSpace(safeName) ? "Unknown" : safeName;
    }

    private sealed record MetadataImageDestination(
        int SourceRootId,
        string RootPath,
        string RelativeDirectory,
        string DirectoryPath,
        bool IsArtistDirectory = false);
}
