using System.ComponentModel.DataAnnotations;

namespace MusicPlayer.Api.Contracts;

/// <summary>A configured folder that the server is allowed to scan.</summary>
public sealed record CreateSourceRootRequest
{
    [Required, MaxLength(120)]
    public required string Name { get; init; }

    [Required, MaxLength(2048)]
    public required string Path { get; init; }
}

/// <summary>A configured music source visible to an administrator.</summary>
public sealed record SourceRootResponse(int Id, string Name, string Path, int TrackCount, bool IsEnabled);

/// <summary>A browsable directory inside a configured source.</summary>
public sealed record MusicFolderResponse(int Id, int SourceRootId, string Name, string RelativePath);

public sealed record MusicFolderBrowseEntryResponse(int SourceRootId, string Name, string RelativePath);

public sealed record MusicFolderFileResponse(string Name, string RelativePath);

public sealed record MusicFolderContentsResponse(
    int SourceRootId,
    string RootName,
    string RelativePath,
    IReadOnlyList<MusicFolderBrowseEntryResponse> Folders,
    IReadOnlyList<MusicFolderFileResponse> Files);

public enum CoverImageVariant
{
    Tile,
    Track,
    Album,
    Large,
}

public enum ArtistImageVariant
{
    Tile,
    Page,
}

/// <summary>A catalog entry available for browsing and playback.</summary>
public sealed record TrackResponse(
    int Id,
    int SourceRootId,
    int FolderId,
    string RelativePath,
    string Title,
    string Artist,
    string Album,
    string AlbumArtist,
    string Genre,
    uint TrackNumber,
    uint DiscNumber,
    uint Year,
    double DurationSeconds,
    string StreamUrl,
    string CoverUrl,
    string FileExtension);

public sealed record ArtistMetadataResponse(
    string Description,
    string? ImageUrl,
    bool ImageMissing,
    IReadOnlyList<string> ReferencedArtists);

public sealed record PagedResponse<T>(
    IReadOnlyList<T> Items,
    int TotalCount,
    int Page,
    int PageSize);

/// <summary>An album and its earliest catalogued import time, if known.</summary>
public sealed record AlbumSummaryResponse(
    string Album,
    string Artist,
    uint? ReleaseYear,
    int TrackCount,
    double DurationSeconds,
    int CoverTrackId,
    string CoverUrl,
    IReadOnlyList<string> FileExtensions,
    DateTimeOffset? ImportedAt);

/// <summary>An artist and their earliest catalogued import time, if known.</summary>
public sealed record ArtistSummaryResponse(
    string Artist,
    int TrackCount,
    int AlbumCount,
    string CoverUrl,
    string ArtistImageUrl,
    bool ArtistImageMissing,
    DateTimeOffset? ImportedAt);

public sealed record MetadataDescriptionRequest
{
    [Required, MaxLength(1024)]
    public required string Artist { get; init; }

    [MaxLength(20000)]
    public string Description { get; init; } = "";
}

public sealed record MetadataRefreshRequest
{
    [Required, MaxLength(1024)]
    public required string Artist { get; init; }

    [MaxLength(1024)]
    public string Album { get; init; } = "";

    [MaxLength(40)]
    public string ProviderId { get; init; } = "";

    [MaxLength(128)]
    public string CandidateId { get; init; } = "";
}

public sealed record MetadataRefreshPreviewResponse(
    bool Found,
    string MusicBrainzId,
    string Description,
    string? ImageDataUrl,
    string? ImageProvider);

public sealed record MetadataImageRequest
{
    [Required, MaxLength(1024)]
    public required string Artist { get; init; }

    [MaxLength(1024)]
    public string Album { get; init; } = "";

    [Required, MinLength(8), MaxLength(10485760)]
    public required byte[] Image { get; init; }
}

public sealed record MetadataRefreshResponse(
    bool Found,
    string MusicBrainzId,
    string Description,
    string? ImageUrl,
    bool ImageMissing,
    DateTimeOffset UpdatedAt,
    bool ImageUpdated = false,
    string? ImageProvider = null);

/// <summary>An album grouped from embedded track metadata.</summary>
public sealed record AlbumResponse(
    string Album,
    string Artist,
    int TrackCount,
    double DurationSeconds,
    int CoverTrackId,
    IReadOnlyList<TrackResponse> Tracks);

/// <summary>Summary of a completed source scan.</summary>
public sealed record ScanResponse(int SourceRootId, int DiscoveredTracks, int UnreadableTracks);

/// <summary>Results of removing missing filesystem entries from the library catalog.</summary>
public sealed record DatabaseCleanupResponse(int RemovedTracks, int RemovedFolders, IReadOnlyList<string> SkippedRoots);

/// <summary>Summary of metadata refreshed for one configured source root.</summary>
public sealed record RootMetadataRefreshResponse(
    int SourceRootId,
    int ArtistsProcessed,
    int AlbumsProcessed,
    int ArtistImagesUpdated,
    int AlbumImagesUpdated);

/// <summary>Current status of a background source-root operation.</summary>
public sealed record LibraryOperationStatus(
    Guid Id,
    int SourceRootId,
    string RootName,
    string OperationType,
    string State,
    string Message,
    int CompletedUnits,
    int TotalUnits,
    DateTimeOffset StartedAt,
    DateTimeOffset? FinishedAt);

/// <summary>A media file resolved from a catalog record.</summary>
public sealed record ResolvedMedia(string FullPath, string ContentType);

/// <summary>Embedded cover art and its validated media type.</summary>
public sealed record CoverImage(byte[] Data, string ContentType);
