using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace MusicPlayer.Api.Data.Migrations
{
    /// <inheritdoc />
    public partial class AddGenreAnalysisEvidence : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql("""UPDATE "Tracks" SET "PredictedGenre" = ''""");

            migrationBuilder.AddColumn<float>(
                name: "GenreMargin",
                table: "TrackAudioAnalyses",
                type: "REAL",
                nullable: false,
                defaultValue: 0f);

            migrationBuilder.AddColumn<float>(
                name: "GenreScore",
                table: "TrackAudioAnalyses",
                type: "REAL",
                nullable: false,
                defaultValue: 0f);

            migrationBuilder.AddColumn<bool>(
                name: "GenreTagAgreement",
                table: "TrackAudioAnalyses",
                type: "INTEGER",
                nullable: false,
                defaultValue: false);

            migrationBuilder.AddColumn<bool>(
                name: "HasComparableTaggedGenre",
                table: "TrackAudioAnalyses",
                type: "INTEGER",
                nullable: false,
                defaultValue: false);

            migrationBuilder.AddColumn<float>(
                name: "TaggedGenreScore",
                table: "TrackAudioAnalyses",
                type: "REAL",
                nullable: false,
                defaultValue: 0f);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql("""
                UPDATE "Tracks"
                SET "PredictedGenre" = COALESCE(
                    (SELECT "Genre" FROM "TrackAudioAnalyses" WHERE "TrackId" = "Tracks"."Id"), '')
                """);

            migrationBuilder.DropColumn(
                name: "GenreMargin",
                table: "TrackAudioAnalyses");

            migrationBuilder.DropColumn(
                name: "GenreScore",
                table: "TrackAudioAnalyses");

            migrationBuilder.DropColumn(
                name: "GenreTagAgreement",
                table: "TrackAudioAnalyses");

            migrationBuilder.DropColumn(
                name: "HasComparableTaggedGenre",
                table: "TrackAudioAnalyses");

            migrationBuilder.DropColumn(
                name: "TaggedGenreScore",
                table: "TrackAudioAnalyses");
        }
    }
}
