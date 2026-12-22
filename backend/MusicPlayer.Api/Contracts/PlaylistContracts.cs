using System.ComponentModel.DataAnnotations;

namespace MusicPlayer.Api.Contracts;

/// <summary>Playlist name, ordered track IDs, and optional background selection.</summary>
public sealed record UpdatePlaylistRequest
{
    [Required, MaxLength(200)]
    public required string Name { get; init; }
    [Required]
    public required int[] TrackIds { get; init; }
    [Range(1, 20)]
    public int? BackgroundId { get; init; }
    public bool IsDynamic { get; init; }
    public bool IsRadio { get; init; }
    public int? FolderId { get; init; }
    [MaxLength(1024)]
    public string? Artist { get; init; }
    [MaxLength(1024)]
    public string? Title { get; init; }
    [MaxLength(1024)]
    public string? Album { get; init; }
    public uint? Year { get; init; }
    [MaxLength(256)]
    public string? Genre { get; init; }
}

/// <summary>A personal playlist and its ordered tracks.</summary>
public sealed record PlaylistResponse(
    int Id, string Name, IReadOnlyList<TrackResponse> Tracks, int UnavailableTrackCount, int BackgroundId,
    bool IsDynamic, bool IsRadio, int? FolderId, string Artist, string Title, string Album, uint? Year, string Genre);

public sealed record DynamicPlaylistResponse(
    IReadOnlyList<TrackResponse> Tracks, bool IsRadio);

public sealed record DynamicPlaylistTreeResponse(
    int FolderId, string Name, IReadOnlyList<DynamicPlaylistArtistResponse> Artists);

public sealed record DynamicPlaylistArtistResponse(
    string Name, IReadOnlyList<DynamicPlaylistAlbumResponse> Albums);

public sealed record DynamicPlaylistAlbumResponse(string Name, uint? Year);
