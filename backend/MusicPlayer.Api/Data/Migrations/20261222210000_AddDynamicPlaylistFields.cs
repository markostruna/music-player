using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using MusicPlayer.Api.Data;

#nullable disable

namespace MusicPlayer.Api.Data.Migrations;

[DbContext(typeof(MusicDbContext))]
[Migration("20261222210000_AddDynamicPlaylistFields")]
public sealed class AddDynamicPlaylistFields : Migration
{
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.AddColumn<bool>("IsDynamic", "Playlists", nullable: false, defaultValue: false);
        migrationBuilder.AddColumn<bool>("IsRadio", "Playlists", nullable: false, defaultValue: false);
        migrationBuilder.AddColumn<int>("FolderId", "Playlists", nullable: true);
        migrationBuilder.AddColumn<string>("Artist", "Playlists", maxLength: 1024, nullable: false, defaultValue: "");
        migrationBuilder.AddColumn<string>("Title", "Playlists", maxLength: 1024, nullable: false, defaultValue: "");
        migrationBuilder.AddColumn<string>("Album", "Playlists", maxLength: 1024, nullable: false, defaultValue: "");
        migrationBuilder.AddColumn<uint>("Year", "Playlists", nullable: true);
        migrationBuilder.AddColumn<string>("Genre", "Playlists", maxLength: 256, nullable: false, defaultValue: "");
    }

    protected override void Down(MigrationBuilder migrationBuilder)
    {
        foreach (var column in new[] { "IsDynamic", "IsRadio", "FolderId", "Artist", "Title", "Album", "Year", "Genre" })
            migrationBuilder.DropColumn(column, "Playlists");
    }
}
