import { Component, inject, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgTemplateOutlet } from '@angular/common';
import { Router, RouterLink } from '@angular/router';
import {
  BUILT_IN_PLAYLISTS,
  playlistBackgroundUrl,
  PlaylistService,
} from '@shared/services/playlist.service';
import { DynamicPlaylistTree, MusicLibraryApi } from '@shared/services/music-library-api';

interface FolderTreeNode {
  kind: 'folder' | 'artist' | 'album';
  name: string;
  folderId?: number;
  artist?: string;
  album?: string;
  year?: number | null;
  children: FolderTreeNode[];
  expanded: boolean;
}

@Component({
  selector: 'app-playlists-page',
  imports: [FormsModule, RouterLink, NgTemplateOutlet],
  templateUrl: './playlists-page.html',
})
export class PlaylistsPage implements OnInit {
  private readonly service = inject(PlaylistService);
  private readonly router = inject(Router);
  private readonly library = inject(MusicLibraryApi);
  readonly builtIns = BUILT_IN_PLAYLISTS;
  readonly playlistBackgroundUrl = playlistBackgroundUrl;
  readonly playlists = this.service.playlists;
  readonly error = signal('');
  readonly busy = signal(false);
  name = '';
  isDynamic = false;
  isRadio = false;
  folderId: number | null = null;
  artist = '';
  title = '';
  album = '';
  year: number | null = null;
  genre = '';
  readonly folders = signal<DynamicPlaylistTree[]>([]);
  readonly folderDialogOpen = signal(false);
  readonly folderTree = signal<FolderTreeNode[]>([]);
  readonly selectedFolderName = signal('All folders');

  ngOnInit(): void {
    void this.service.load().catch(() => this.error.set('Playlists could not be loaded.'));
    void this.library.getDynamicPlaylistTree().then((folders) => {
      this.folders.set(folders);
      this.folderTree.set(this.buildFolderTree(folders));
    })
      .catch(() => this.error.set('Playlist folders could not be loaded.'));
  }

  openFolderDialog(): void {
    if (this.isDynamic) this.folderDialogOpen.set(true);
  }

  closeFolderDialog(): void {
    this.folderDialogOpen.set(false);
  }

  selectTreeNode(node: FolderTreeNode | null): void {
    this.folderId = node?.kind === 'folder' ? node.folderId ?? null : null;
    this.artist = node?.kind === 'artist' || node?.kind === 'album' ? node.artist ?? '' : '';
    this.album = node?.kind === 'album' ? node.album ?? '' : '';
    this.selectedFolderName.set(node ? node.name : 'All folders');
    this.closeFolderDialog();
  }

  toggleTreeNode(node: FolderTreeNode, event: Event): void {
    event.stopPropagation();
    node.expanded = !node.expanded;
    this.folderTree.update((tree) => [...tree]);
  }

  private buildFolderTree(folders: DynamicPlaylistTree[]): FolderTreeNode[] {
    return folders.map((folder) => ({
      kind: 'folder', name: folder.name, folderId: folder.folderId, children: folder.artists.map((artist) => ({
        kind: 'artist', name: artist.name, artist: artist.name, children: artist.albums.map((album) => ({
          kind: 'album', name: album.name, artist: artist.name, album: album.name,
          year: album.year, children: [], expanded: false,
        })), expanded: false,
      })), expanded: false,
    }));
  }

  async create(): Promise<void> {
    if (!this.name.trim() || this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      const playlist = await this.service.create(this.name.trim(), {
        isDynamic: this.isDynamic, isRadio: this.isRadio, folderId: this.folderId,
        artist: this.artist, title: this.title, album: this.album, year: this.year, genre: this.genre,
      });
      await this.router.navigate(['/playlists', playlist.id]);
    } catch {
      this.error.set('Playlist could not be created.');
    } finally {
      this.busy.set(false);
    }
  }
}
