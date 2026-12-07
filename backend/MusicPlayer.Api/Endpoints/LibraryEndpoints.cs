using Microsoft.AspNetCore.Http.HttpResults;
using MusicPlayer.Api.Contracts;
using MusicPlayer.Api.Data;
using MusicPlayer.Api.Services;
using MusicPlayer.Api.Services.Identification;

namespace MusicPlayer.Api.Endpoints;

public static class LibraryEndpoints
{
    public static void MapLibraryEndpoints(this WebApplication app)
    {
        var library = app.MapGroup("/api/library").WithTags("Library").RequireAuthorization();
        library.MapGet("/tracks", async (IMusicLibraryService music, CancellationToken cancellationToken) =>
                TypedResults.Ok(await music.GetTracksAsync(cancellationToken)))
            .WithName("ListTracks")
            .WithSummary("Lists playable tracks in configured music sources.");
        library.MapGet("/tracks/search", async Task<Results<Ok<IReadOnlyList<TrackResponse>>, BadRequest<string>>> (
            string? query,
            int? folderId,
            int? sourceRootId,
            string? folderPath,
            IMusicLibraryService music,
            CancellationToken cancellationToken) =>
        {
            if (query?.Length > 256 ||
                folderId < 1 ||
                sourceRootId < 1 ||
                folderPath?.Length > 2048 ||
                sourceRootId.HasValue != (folderPath is not null))
            {
                return TypedResults.BadRequest("Search text or folder filter is invalid.");
            }

            return TypedResults.Ok(await music.SearchTracksAsync(
                query,
                cancellationToken,
                folderId,
                sourceRootId,
                folderPath));
        })
        .WithName("SearchTracks")
        .WithSummary("Returns all matching tracks for playback queues.");
        library.MapGet("/tracks/page", async Task<Results<Ok<PagedResponse<TrackResponse>>, BadRequest<string>>> (
            string? query,
            int page,
            int pageSize,
            IMusicLibraryService music,
            CancellationToken cancellationToken,
            bool random = false,
            int? folderId = null,
            int? sourceRootId = null,
            string? folderPath = null) =>
        {
            if (page < 1 ||
                pageSize is < 1 or > 200 ||
                query?.Length > 256 ||
                folderId < 1 ||
                sourceRootId < 1 ||
                folderPath?.Length > 2048 ||
                sourceRootId.HasValue != (folderPath is not null))
            {
                return TypedResults.BadRequest("Page, page size, search text, or folder filter is invalid.");
            }

            return TypedResults.Ok(await music.GetTracksPageAsync(
                query,
                page,
                pageSize,
                cancellationToken,
                random,
                folderId,
                sourceRootId,
                folderPath));
        })
        .WithName("ListTrackPage")
        .WithSummary("Searches and returns one page of playable tracks.");
        library.MapGet("/albums/page", async Task<Results<Ok<PagedResponse<AlbumSummaryResponse>>, BadRequest<string>>> (
            string? query,
            int page,
            int pageSize,
            IMusicLibraryService music,
            CancellationToken cancellationToken,
            bool random = false) =>
        {
            if (page < 1 || pageSize is < 1 or > 200 || query?.Length > 256)
            {
                return TypedResults.BadRequest("Page, page size, or search text is invalid.");
            }

            return TypedResults.Ok(await music.GetAlbumsPageAsync(query, page, pageSize, cancellationToken, random));
        })
        .WithName("ListAlbumPage")
        .WithSummary("Searches and returns one page of album summaries.");
        library.MapGet("/albums/recent", async (IMusicLibraryService music, CancellationToken cancellationToken) =>
                TypedResults.Ok(await music.GetRecentAlbumsAsync(cancellationToken)))
            .WithName("ListRecentlyAddedAlbums")
            .WithSummary("Returns up to seven albums ordered by their first catalogued import time.");
        library.MapGet("/albums/tracks", async Task<Results<Ok<IReadOnlyList<TrackResponse>>, BadRequest<string>>> (
            string artist,
            string album,
            IMusicLibraryService music,
            CancellationToken cancellationToken) =>
        {
            if (artist.Length > 1024 || album.Length > 1024)
            {
                return TypedResults.BadRequest("Album artist and title cannot exceed 1024 characters.");
            }

            return TypedResults.Ok(await music.GetAlbumTracksAsync(artist, album, cancellationToken));
        })
        .WithName("ListAlbumTracks")
        .WithSummary("Lists tracks for one album.");
        library.MapGet("/albums/by-track/{trackId:int}/tracks", async (
            int trackId,
            IMusicLibraryService music,
            CancellationToken cancellationToken) =>
                TypedResults.Ok(await music.GetAlbumTracksByTrackIdAsync(trackId, cancellationToken)))
            .WithName("ListAlbumTracksByTrackId")
            .WithSummary("Lists album tracks based on one catalogued track.");
        library.MapGet("/artists/page", async Task<Results<Ok<PagedResponse<ArtistSummaryResponse>>, BadRequest<string>>> (
            string? query,
            int page,
            int pageSize,
            IMusicLibraryService music,
            CancellationToken cancellationToken,
            bool random = false) =>
        {
            if (page < 1 || pageSize is < 1 or > 200 || query?.Length > 256)
            {
                return TypedResults.BadRequest("Page, page size, or search text is invalid.");
            }

            return TypedResults.Ok(await music.GetArtistsPageAsync(query, page, pageSize, cancellationToken, random));
        })
        .WithName("ListArtistPage")
        .WithSummary("Searches and returns one page of artist summaries.");
        library.MapGet("/artists/tracks", async Task<Results<Ok<IReadOnlyList<TrackResponse>>, BadRequest<string>>> (
            string artist,
            IMusicLibraryService music,
            CancellationToken cancellationToken) =>
        {
            if (artist.Length > 1024)
            {
                return TypedResults.BadRequest("Artist name cannot exceed 1024 characters.");
            }

            return TypedResults.Ok(await music.GetArtistTracksAsync(artist, cancellationToken));
        })
        .WithName("ListArtistTracks")
        .WithSummary("Lists tracks for one artist.");
        library.MapGet("/artists/metadata", async Task<Results<Ok<ArtistMetadataResponse>, BadRequest<string>>> (
            string artist,
            IMusicLibraryService music,
            CancellationToken cancellationToken) =>
        {
            if (string.IsNullOrWhiteSpace(artist) || artist.Length > 1024)
            {
                return TypedResults.BadRequest("Artist name is required and cannot exceed 1024 characters.");
            }

            return TypedResults.Ok(await music.GetArtistMetadataAsync(artist, cancellationToken));
        })
        .WithName("GetArtistMetadata")
        .WithSummary("Gets description and image details for one artist.");
        library.MapGet("/folders", async (IMusicLibraryService music, CancellationToken cancellationToken) =>
                TypedResults.Ok(await music.GetLibraryFolderRootsAsync(cancellationToken)))
            .WithName("ListLibraryFolders")
            .WithSummary("Lists configured music folders for browsing.");
        library.MapGet("/folders/{sourceRootId:int}", async Task<Results<
            Ok<MusicFolderContentsResponse>,
            NotFound,
            BadRequest<string>,
            Conflict<string>>> (
            int sourceRootId,
            string? path,
            IMusicLibraryService music,
            CancellationToken cancellationToken) =>
        {
            if (sourceRootId < 1 || path?.Length > 2048)
            {
                return TypedResults.BadRequest("The source folder or relative path is invalid.");
            }

            try
            {
                var contents = await music.BrowseLibraryFolderAsync(sourceRootId, path, cancellationToken);
                return contents is null
                    ? TypedResults.NotFound()
                    : TypedResults.Ok(contents);
            }
            catch (ArgumentException exception)
            {
                return TypedResults.BadRequest(exception.Message);
            }
            catch (InvalidOperationException exception)
            {
                return TypedResults.Conflict(exception.Message);
            }
        })
        .WithName("BrowseLibraryFolder")
        .WithSummary("Lists physical subfolders and files in a configured music folder.");
        library.MapGet("/albums", async (IMusicLibraryService music, CancellationToken cancellationToken) =>
                TypedResults.Ok(await music.GetAlbumsAsync(cancellationToken)))
            .WithName("ListAlbums")
            .WithSummary("Groups playable tracks into albums.");
        library.MapGet("/tracks/{trackId:int}/stream", async Task<Results<PhysicalFileHttpResult, NotFound>> (
            int trackId,
            IMusicLibraryService music,
            CancellationToken cancellationToken) =>
        {
            var media = await music.ResolveStreamAsync(trackId, cancellationToken);
            return media is null
                ? TypedResults.NotFound()
                : TypedResults.PhysicalFile(media.FullPath, media.ContentType, enableRangeProcessing: true);
        })
        .WithName("StreamTrack")
        .WithSummary("Streams a catalogued track with HTTP range support.");
        library.MapGet("/tracks/{trackId:int}/cover", async Task<Results<FileContentHttpResult, NotFound, BadRequest<string>>> (
            int trackId,
            string? variant,
            HttpContext context,
            IMusicLibraryService music,
            CancellationToken cancellationToken) =>
        {
            var coverVariant = variant?.Trim().ToLowerInvariant() switch
            {
                null or "" or "track" => CoverImageVariant.Track,
                "tile" => CoverImageVariant.Tile,
                "album" => CoverImageVariant.Album,
                "large" => CoverImageVariant.Large,
                _ => (CoverImageVariant?)null,
            };
            if (!coverVariant.HasValue)
            {
                return TypedResults.BadRequest("Cover variant must be tile, track, album, or large.");
            }

            var image = await music.ResolveCoverAsync(trackId, cancellationToken, coverVariant.Value);
            if (image is null)
            {
                return TypedResults.NotFound();
            }

            context.Response.Headers.CacheControl = "private, max-age=2592000";
            return TypedResults.File(image.Data, image.ContentType);
        })
        .WithName("GetTrackCover")
        .WithSummary("Returns the embedded cover art for a track.");
        library.MapGet("/artists/{key}/image", async Task<Results<FileContentHttpResult, NotFound, BadRequest<string>>> (
            string key,
            string? variant,
            HttpContext context,
            IMusicLibraryService music,
            CancellationToken cancellationToken) =>
        {
            var imageVariant = variant?.Trim().ToLowerInvariant() switch
            {
                null or "" or "page" => ArtistImageVariant.Page,
                "tile" => ArtistImageVariant.Tile,
                _ => (ArtistImageVariant?)null,
            };
            if (!imageVariant.HasValue)
            {
                return TypedResults.BadRequest("Artist image variant must be tile or page.");
            }

            var image = await music.ResolveArtistImageAsync(key, cancellationToken, imageVariant.Value);
            if (image is null)
            {
                return TypedResults.NotFound();
            }

            context.Response.Headers.CacheControl = "private, max-age=2592000";
            return TypedResults.File(image.Data, image.ContentType);
        })
        .WithName("GetArtistImage")
        .WithSummary("Returns an artist image stored in the application data folder.");

        var roots = app.MapGroup("/api/admin/roots")
            .WithTags("Source roots")
            .RequireAuthorization(policy => policy.RequireRole(UserRole.Admin.ToString()));
        roots.MapGet("/", async (IMusicLibraryService music, CancellationToken cancellationToken) =>
                TypedResults.Ok(await music.GetRootsAsync(cancellationToken)))
            .WithName("ListSourceRoots")
            .WithSummary("Lists configured source roots for an administrator.");
        roots.MapGet("/folders", async (IMusicLibraryService music, CancellationToken cancellationToken) =>
                TypedResults.Ok(await music.GetFoldersAsync(cancellationToken)))
            .WithName("ListMusicFolders")
            .WithSummary("Lists browsable folders within configured roots.");
        roots.MapPost("/", async Task<Results<Created<SourceRootResponse>, BadRequest<string>, Conflict<string>>> (
            CreateSourceRootRequest request,
            IMusicLibraryService music,
            CancellationToken cancellationToken) =>
        {
            try
            {
                var root = await music.AddRootAsync(request, cancellationToken);
                return TypedResults.Created($"/api/admin/roots/{root.Id}", root);
            }
            catch (ArgumentException exception)
            {
                return TypedResults.BadRequest(exception.Message);
            }
            catch (InvalidOperationException exception)
            {
                return TypedResults.Conflict(exception.Message);
            }
        })
        .AddEndpointFilter<CsrfEndpointFilter>()
        .WithName("AddSourceRoot")
        .WithSummary("Adds a music folder that the scanner is allowed to access.");
        roots.MapDelete("/{rootId:int}", async Task<Results<NoContent, NotFound, Conflict<string>>> (
            int rootId,
            IMusicLibraryService music,
            LibraryOperationManager operations,
            CancellationToken cancellationToken) =>
        {
            try
            {
                if (!operations.TryBeginRootRemoval(rootId))
                {
                    return TypedResults.Conflict("A library operation is running, so the source root cannot be removed.");
                }

                try
                {
                    return await music.RemoveRootAsync(rootId, cancellationToken)
                        ? TypedResults.NoContent()
                        : TypedResults.NotFound();
                }
                finally
                {
                    operations.EndRootRemoval(rootId);
                }
            }
            catch (InvalidOperationException exception)
            {
                return TypedResults.Conflict(exception.Message);
            }
        })
        .AddEndpointFilter<CsrfEndpointFilter>()
        .WithName("RemoveSourceRoot")
        .WithSummary("Removes a source root and its catalog entries without deleting music files.");
        roots.MapPost("/{rootId:int}/scan", async Task<Results<Accepted<LibraryOperationStatus>, NotFound, Conflict<string>>> (
            int rootId,
            IMusicLibraryService music,
            LibraryOperationManager operations,
            CancellationToken cancellationToken) =>
        {
            var root = (await music.GetRootsAsync(cancellationToken))
                .SingleOrDefault(item => item.Id == rootId && item.IsEnabled);
            if (root is null)
            {
                return TypedResults.NotFound();
            }

            var operation = operations.TryStart(rootId, root.Name, LibraryOperationManager.ScanOperation);
            if (operation is null)
            {
                return TypedResults.Conflict("Another library operation is already running.");
            }

            return TypedResults.Accepted($"/api/admin/operations/{operation.Id}", operation);
        })
        .AddEndpointFilter<CsrfEndpointFilter>()
        .WithName("ScanSourceRoot")
        .WithSummary("Starts a background scan of a configured source folder.");
        roots.MapPost("/{rootId:int}/metadata-refresh", async Task<Results<Accepted<LibraryOperationStatus>, NotFound, Conflict<string>>> (
            int rootId,
            IMusicLibraryService music,
            LibraryOperationManager operations,
            CancellationToken cancellationToken) =>
        {
            var root = (await music.GetRootsAsync(cancellationToken))
                .SingleOrDefault(item => item.Id == rootId && item.IsEnabled);
            if (root is null)
            {
                return TypedResults.NotFound();
            }

            var operation = operations.TryStart(
                rootId,
                root.Name,
                LibraryOperationManager.MetadataRefreshOperation);
            if (operation is null)
            {
                return TypedResults.Conflict("Another library operation is already running.");
            }

            return TypedResults.Accepted($"/api/admin/operations/{operation.Id}", operation);
        })
        .AddEndpointFilter<CsrfEndpointFilter>()
        .WithName("RefreshSourceRootMetadata")
        .WithSummary("Starts refreshing metadata and images for artists and albums in a source folder.");

        var adminOperations = app.MapGroup("/api/admin/operations")
            .WithTags("Library operations")
            .RequireAuthorization(policy => policy.RequireRole(UserRole.Admin.ToString()));
        adminOperations.MapPost("/clean-database", Results<Accepted<LibraryOperationStatus>, Conflict<string>> (
            LibraryOperationManager operations) =>
        {
            var operation = operations.TryStart(0, "database", LibraryOperationManager.DatabaseCleanupOperation);
            return operation is null
                ? TypedResults.Conflict("Another library operation is already running.")
                : TypedResults.Accepted($"/api/admin/operations/{operation.Id}", operation);
        })
        .AddEndpointFilter<CsrfEndpointFilter>()
        .WithName("CleanLibraryDatabase")
        .WithSummary("Starts removing missing track and folder entries without deleting files.");
        adminOperations.MapGet("/active", Results<Ok<LibraryOperationStatus>, NoContent> (
            LibraryOperationManager operations) =>
        {
            var operation = operations.GetActive();
            return operation is null
                ? TypedResults.NoContent()
                : TypedResults.Ok(operation);
        })
        .WithName("GetActiveLibraryOperation")
        .WithSummary("Gets the active background library operation, if one exists.");
        adminOperations.MapGet("/{operationId:guid}", Results<Ok<LibraryOperationStatus>, NotFound> (
            Guid operationId,
            LibraryOperationManager operations) =>
        {
            var operation = operations.Get(operationId);
            if (operation is null)
            {
                return TypedResults.NotFound();
            }

            return TypedResults.Ok(operation);
        })
        .WithName("GetLibraryOperation")
        .WithSummary("Gets the current status of a background library operation.");

        var adminTracks = app.MapGroup("/api/admin/tracks")
            .WithTags("Track management")
            .RequireAuthorization(policy => policy.RequireRole(UserRole.Admin.ToString()));
        adminTracks.MapPatch("/{trackId:int}/metadata", async (int trackId, MusicMetadataPatch changes, IMusicLibraryService music, CancellationToken cancellationToken) =>
                TypedResults.Ok(await music.UpdateMetadataAsync([trackId], changes, cancellationToken)))
            .AddEndpointFilter<CsrfEndpointFilter>()
            .WithName("UpdateTrackMetadata")
            .WithSummary("Updates common embedded tags on one track.");
        adminTracks.MapPost("/metadata", async (BatchMetadataRequest request, IMusicLibraryService music, CancellationToken cancellationToken) =>
                TypedResults.Ok(await music.UpdateMetadataAsync(request.TrackIds, request.Changes, cancellationToken)))
            .AddEndpointFilter<CsrfEndpointFilter>()
            .WithName("BatchUpdateTrackMetadata")
            .WithSummary("Updates common embedded tags on selected tracks.");
        adminTracks.MapPost("/cover", async Task<Results<Ok<BatchMutationResponse>, BadRequest<string>>> (
            BatchCoverRequest request,
            IMusicLibraryService music,
            CancellationToken cancellationToken) =>
        {
            try
            {
                return TypedResults.Ok(await music.UpdateCoverAsync(request.TrackIds, request.Image, cancellationToken));
            }
            catch (ArgumentException exception)
            {
                return TypedResults.BadRequest(exception.Message);
            }
        })
        .AddEndpointFilter<CsrfEndpointFilter>()
        .WithName("BatchUpdateTrackCover")
        .WithSummary("Replaces embedded front cover art for selected tracks.");
        adminTracks.MapPost("/move", async Task<Results<Ok<BatchMutationResponse>, NotFound>> (
            MoveTracksRequest request,
            IMusicLibraryService music,
            CancellationToken cancellationToken) =>
        {
            try
            {
                return TypedResults.Ok(await music.MoveTracksAsync(request.TrackIds, request.DestinationFolderId, cancellationToken));
            }
            catch (KeyNotFoundException)
            {
                return TypedResults.NotFound();
            }
        })
        .AddEndpointFilter<CsrfEndpointFilter>()
        .WithName("MoveTracks")
        .WithSummary("Moves selected tracks to a folder in a configured source root.");

        var adminMetadata = app.MapGroup("/api/admin/metadata")
        .WithTags("Metadata management")
        .RequireAuthorization(policy => policy.RequireRole(UserRole.Admin.ToString()));
        adminMetadata.MapPost("/artists/refresh", async Task<Results<Ok<MetadataRefreshResponse>, BadRequest<string>>> (
        MetadataRefreshRequest request,
        IMusicLibraryService music,
        CancellationToken cancellationToken) =>
        {
        if (string.IsNullOrWhiteSpace(request.Artist))
        {
            return TypedResults.BadRequest("Artist is required.");
        }

        if (string.IsNullOrWhiteSpace(request.CandidateId))
        {
            return TypedResults.Ok(await music.RefreshArtistMetadataAsync(request.Artist, cancellationToken));
        }

        if (string.IsNullOrWhiteSpace(request.ProviderId))
        {
            return TypedResults.BadRequest("Provider and candidate are required.");
        }

        return TypedResults.Ok(await music.RefreshArtistMetadataAsync(
            request.Artist,
            request.ProviderId,
            request.CandidateId,
            cancellationToken));
        })
        .AddEndpointFilter<CsrfEndpointFilter>()
        .WithName("RefreshArtistMetadata")
        .WithSummary("Refreshes one artist's description and image from linked metadata providers.");
        adminMetadata.MapPost("/albums/refresh", async Task<Results<Ok<MetadataRefreshResponse>, BadRequest<string>>> (
        MetadataRefreshRequest request,
        IMusicLibraryService music,
        CancellationToken cancellationToken) =>
        {
        if (string.IsNullOrWhiteSpace(request.Artist) || string.IsNullOrWhiteSpace(request.Album))
        {
            return TypedResults.BadRequest("Artist and album are required.");
        }

        if (string.IsNullOrWhiteSpace(request.CandidateId))
        {
            return TypedResults.Ok(await music.RefreshAlbumMetadataAsync(request.Artist, request.Album, cancellationToken));
        }

        if (string.IsNullOrWhiteSpace(request.ProviderId))
        {
            return TypedResults.BadRequest("Provider and candidate are required.");
        }

        return TypedResults.Ok(await music.RefreshAlbumMetadataAsync(
            request.Artist,
            request.Album,
            request.ProviderId,
            request.CandidateId,
            cancellationToken));
        })
        .AddEndpointFilter<CsrfEndpointFilter>()
        .WithName("RefreshAlbumMetadata")
        .WithSummary("Refreshes one album's description and artwork from linked metadata providers.");
        adminMetadata.MapPost("/albums/preview", async Task<Results<Ok<MetadataRefreshPreviewResponse>, BadRequest<string>, ProblemHttpResult>> (
            MetadataRefreshRequest request,
            IMusicLibraryService music,
            CancellationToken cancellationToken) =>
        {
            if (string.IsNullOrWhiteSpace(request.Artist)
                || string.IsNullOrWhiteSpace(request.Album)
                || string.IsNullOrWhiteSpace(request.ProviderId)
                || string.IsNullOrWhiteSpace(request.CandidateId))
            {
                return TypedResults.BadRequest("Artist, album, provider, and candidate are required.");
            }

            try
            {
                return TypedResults.Ok(await music.PreviewAlbumMetadataAsync(
                    request.Artist,
                    request.Album,
                    request.ProviderId,
                    request.CandidateId,
                    cancellationToken));
            }
            catch (AlbumProviderException exception)
            {
                return TypedResults.Problem(exception.Message, statusCode: StatusCodes.Status502BadGateway);
            }
            catch (ArgumentException exception)
            {
                return TypedResults.BadRequest(exception.Message);
            }
        })
        .AddEndpointFilter<CsrfEndpointFilter>()
        .WithName("PreviewAlbumMetadataCandidate")
        .WithSummary("Previews metadata for a selected album provider candidate without saving it.");
        adminMetadata.MapPut("/artists/description", async (MetadataDescriptionRequest request, IMusicLibraryService music, CancellationToken cancellationToken) =>
        {
            await music.UpdateArtistDescriptionAsync(request, cancellationToken);
            return TypedResults.NoContent();
        })
        .AddEndpointFilter<CsrfEndpointFilter>()
        .WithName("UpdateArtistDescription");
        adminMetadata.MapPut("/artists/image", async Task<Results<NoContent, BadRequest<string>>> (
        MetadataImageRequest request,
        IMusicLibraryService music,
        CancellationToken cancellationToken) =>
        {
        try
        {
            await music.UpdateMetadataImageAsync(request, album: false, cancellationToken);
            return TypedResults.NoContent();
        }
        catch (ArgumentException exception)
        {
            return TypedResults.BadRequest(exception.Message);
        }
        })
        .AddEndpointFilter<CsrfEndpointFilter>()
        .WithName("UpdateArtistImage");
        adminMetadata.MapPut("/albums/image", async Task<Results<NoContent, BadRequest<string>>> (
        MetadataImageRequest request,
        IMusicLibraryService music,
        CancellationToken cancellationToken) =>
        {
        try
        {
            await music.UpdateMetadataImageAsync(request, album: true, cancellationToken);
            return TypedResults.NoContent();
        }
        catch (ArgumentException exception)
        {
            return TypedResults.BadRequest(exception.Message);
        }
        })
        .AddEndpointFilter<CsrfEndpointFilter>()
        .WithName("UpdateAlbumImage");
    }
}
