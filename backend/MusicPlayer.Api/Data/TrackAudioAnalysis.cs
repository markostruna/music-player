namespace MusicPlayer.Api.Data;

public sealed class TrackAudioAnalysis
{
    public int TrackId { get; set; }
    public MusicTrack? Track { get; set; }
    public long FileSize { get; set; }
    public DateTimeOffset LastWriteTime { get; set; }
    public int Version { get; set; }
    public required string Genre { get; set; }
    public float GenreScore { get; set; }
    public float GenreMargin { get; set; }
    public float TaggedGenreScore { get; set; } = -1;
    public bool HasComparableTaggedGenre { get; set; }
    public bool GenreTagAgreement { get; set; }
    public required string EmbeddingJson { get; set; }
}
