import Phaser from 'phaser';

const MAP_URL = 'atlas/demo_atlas.json';
const ATLAS_DIR = 'atlas/';

// Résolution des textures découpées (1 = pleine résolution 1024x1600 par tuile).
// 0.5 divise la mémoire GPU par 4 sans perte visible une fois dézoomé.
const TEXTURE_SCALE = 1;
// Personnage
const CHARACTERS = ['woman', 'man']; // public/chars/<nom>.png, Tab pour changer
const CHAR_SCALE = 0.5; // échelle commune aux deux images (~250 px de haut, une tuile fait 1024 de large)
const ZOOM_TRANSITION_MS = 1000; // durée de la transition de zoom (touche Espace)
const CHAR_SPEED = 700; // pixels monde par seconde
// Calques dessinés sous le personnage, sans tri de profondeur.
const GROUND_LAYERS = ['eau', 'sol', 'rive bas'];
// Chevauchement entre tuiles voisines, en pixels écran, pour masquer les jointures
// dues au filtrage des bords des losanges.
const SEAM_OVERLAP_PX = 1;

const FLIP_H = 0x80000000;
const FLIP_V = 0x40000000;
const GID_MASK = 0x0fffffff;

// --- Chargement des données Tiled ------------------------------------------

async function decodeLayerData(layer) {
  if (Array.isArray(layer.data)) return layer.data;
  const bytes = Uint8Array.from(atob(layer.data), (c) => c.charCodeAt(0));
  let buffer = bytes.buffer;
  if (layer.compression) {
    const format = layer.compression === 'zlib' ? 'deflate' : layer.compression; // zlib | gzip
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
    buffer = await new Response(stream).arrayBuffer();
  }
  return Array.from(new Uint32Array(buffer));
}

function parseTsx(xmlText) {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  const ts = doc.querySelector('tileset');
  const img = ts.querySelector(':scope > image');
  const offset = ts.querySelector(':scope > tileoffset');
  const animations = {};
  for (const tile of ts.querySelectorAll(':scope > tile')) {
    const frames = [...tile.querySelectorAll('animation > frame')].map((f) => ({
      tileid: +f.getAttribute('tileid'),
      duration: +f.getAttribute('duration'),
    }));
    if (frames.length) animations[+tile.getAttribute('id')] = frames;
  }
  return {
    tilewidth: +ts.getAttribute('tilewidth'),
    tileheight: +ts.getAttribute('tileheight'),
    tilecount: +ts.getAttribute('tilecount'),
    columns: +ts.getAttribute('columns'),
    offsetX: offset ? +offset.getAttribute('x') : 0,
    offsetY: offset ? +offset.getAttribute('y') : 0,
    image: img.getAttribute('source'),
    animations,
  };
}

async function loadMap() {
  const map = await (await fetch(MAP_URL)).json();
  const tilesets = [];
  for (const ref of map.tilesets) {
    if (!ref.source) throw new Error('Seuls les tilesets externes (.tsx) sont gérés');
    const ts = parseTsx(await (await fetch(ATLAS_DIR + ref.source)).text());
    ts.firstgid = ref.firstgid;
    ts.key = ref.source.replace(/\.tsx$/, '');
    tilesets.push(ts);
  }
  for (const layer of map.layers) {
    if (layer.type === 'tilelayer') layer.gids = await decodeLayerData(layer);
  }
  return { map, tilesets };
}

// --- Scène -------------------------------------------------------------------

class MapScene extends Phaser.Scene {
  constructor() {
    super('map');
  }

  preload() {
    for (const name of CHARACTERS) this.load.image(name, `chars/${name}.png`);
  }

  async create() {
    const loading = this.add.text(20, 20, 'Chargement de la map…', { fontSize: '24px', color: '#fff' });
    try {
      const { map, tilesets } = await loadMap();
      for (const ts of tilesets) await this.sliceTileset(ts);
      this.buildMap(map, tilesets);
      this.setupCamera(map, tilesets);
      this.setupCharacter(map);
    } catch (err) {
      console.error(err);
      loading.setText('Erreur : ' + err.message);
      return;
    }
    loading.destroy();
  }

  // L'atlas (10240x12800) dépasse la taille de texture max de nombreux GPU :
  // on le découpe en une texture par tuile.
  async sliceTileset(ts) {
    const blob = await (await fetch(ATLAS_DIR + ts.image)).blob();
    const bitmap = await createImageBitmap(blob);
    const w = Math.round(ts.tilewidth * TEXTURE_SCALE);
    const h = Math.round(ts.tileheight * TEXTURE_SCALE);
    for (let id = 0; id < ts.tilecount; id++) {
      const sx = (id % ts.columns) * ts.tilewidth;
      const sy = Math.floor(id / ts.columns) * ts.tileheight;
      const tex = this.textures.createCanvas(`${ts.key}_${id}`, w, h);
      tex.context.drawImage(bitmap, sx, sy, ts.tilewidth, ts.tileheight, 0, 0, w, h);
      tex.refresh();
    }
    bitmap.close();

    for (const [id, frames] of Object.entries(ts.animations)) {
      this.anims.create({
        key: `${ts.key}_anim_${id}`,
        frames: frames.map((f) => ({ key: `${ts.key}_${f.tileid}`, duration: f.duration })),
        repeat: -1,
      });
    }
  }

  buildMap(map, tilesets) {
    const halfW = map.tilewidth / 2;
    const halfH = map.tileheight / 2;
    const originX = map.height * halfW; // décalage pour que x >= 0
    this.tileSprites = [];
    this.mapTileWidth = map.tilewidth;

    map.layers.forEach((layer, layerIndex) => {
      if (layer.type !== 'tilelayer' || !layer.visible) return;
      const isGround = GROUND_LAYERS.includes(layer.name);
      // L'ordre d'ajout (calque puis ligne puis colonne) reproduit l'ordre de rendu Tiled "right-down".
      for (let row = 0; row < layer.height; row++) {
        for (let col = 0; col < layer.width; col++) {
          const raw = layer.gids[row * layer.width + col];
          const gid = raw & GID_MASK;
          if (!gid) continue;
          const ts = [...tilesets].reverse().find((t) => gid >= t.firstgid);
          const id = gid - ts.firstgid;

          // Tiled aligne le bas-centre de l'image sur le bas du losange de la cellule
          // (+ tileoffset). On place l'origine du sprite au centre du losange pour que
          // l'agrandissement anti-jointures soit symétrique.
          const x = originX + (col - row) * halfW + ts.offsetX;
          const y = (col + row + 1) * halfH;
          const originY = 1 - (halfH + ts.offsetY) / ts.tileheight;

          const sprite = this.add
            .sprite(x, y, `${ts.key}_${id}`)
            .setOrigin(0.5, originY)
            .setAlpha(layer.opacity)
            .setFlip(!!(raw & FLIP_H), !!(raw & FLIP_V));
          if (ts.animations[id]) sprite.play(`${ts.key}_anim_${id}`);

          // Profondeur : le sol reste dessous ; les autres tuiles sont triées avec le
          // personnage selon le y du centre de leur cellule (plus bas = devant).
          // layerIndex départage deux tuiles de la même cellule comme dans Tiled.
          sprite.setDepth(isGround ? -1e6 + layerIndex : y + layerIndex * 1e-3);
          this.tileSprites.push(sprite);
        }
      }
    });
  }

  // Les images des personnages (~2000 px) sont affichées bien plus petites : sans
  // mipmaps, le GPU sous-échantillonne et crée des contours crénelés. On prépare
  // des versions réduites de moitié en moitié (lissage de qualité) et on utilise
  // celle dont la taille est la plus proche de la taille affichée.
  buildCharacterMipmaps() {
    this.charLevels = {};
    for (const name of CHARACTERS) {
      let src = this.textures.get(name).getSourceImage();
      let w = src.width;
      let h = src.height;
      let level = 0;
      while (w > 32 && h > 32) {
        w = Math.max(1, Math.round(w / 2));
        h = Math.max(1, Math.round(h / 2));
        level++;
        const tex = this.textures.createCanvas(`${name}@${level}`, w, h);
        tex.context.imageSmoothingEnabled = true;
        tex.context.imageSmoothingQuality = 'high';
        tex.context.drawImage(src, 0, 0, w, h);
        tex.refresh();
        src = tex.getSourceImage();
      }
      this.charLevels[name] = level;
    }
  }

  updatePlayerTexture() {
    if (!this.player) return;
    const name = CHARACTERS[this.charIndex];
    const displayScale = CHAR_SCALE * this.cameras.main.zoom;
    // Niveau le plus réduit qui reste >= taille affichée (on ne grossit jamais une version réduite).
    const level = Phaser.Math.Clamp(Math.floor(Math.log2(1 / displayScale)), 0, this.charLevels[name]);
    this.player.setTexture(level ? `${name}@${level}` : name);
    // Les versions réduites ont des dimensions arrondies : on cale la hauteur exacte.
    this.player.setScale((CHAR_SCALE * this.textures.get(name).getSourceImage().height) / this.player.height);
  }

  setupCharacter(map) {
    this.buildCharacterMipmaps();
    const halfW = map.tilewidth / 2;
    const halfH = map.tileheight / 2;
    const originX = map.height * halfW;
    // Conversion écran <-> coordonnées de la map (u = colonnes, v = lignes, en cellules).
    this.toMap = (x, y) => {
      const a = (x - originX) / halfW;
      const b = y / halfH;
      return { u: (a + b) / 2, v: (b - a) / 2 };
    };
    this.toWorld = (u, v) => ({ x: originX + (u - v) * halfW, y: (u + v) * halfH });
    this.mapSize = { w: map.width, h: map.height };

    const start = this.toWorld(map.width / 2, map.height / 2);
    this.charIndex = 0;
    this.player = this.add
      .sprite(start.x, start.y, CHARACTERS[0])
      .setOrigin(0.5, 1)
      .setDepth(start.y);
    this.updatePlayerTexture();

    this.cameras.main.startFollow(this.player, true, 0.15, 0.15);

    // Tab : changer de personnage (addKey empêche le navigateur de changer le focus).
    this.input.keyboard.addKey(Phaser.Input.Keyboard.KeyCodes.TAB).on('down', () => {
      this.charIndex = (this.charIndex + 1) % CHARACTERS.length;
      this.updatePlayerTexture();
    });
  }

  setupCamera(map, tilesets) {
    const extraTop = Math.max(...tilesets.map((t) => t.tileheight)) - map.tileheight;
    const worldW = (map.width + map.height) * (map.tilewidth / 2);
    const worldH = (map.width + map.height) * (map.tileheight / 2);
    this.bounds = new Phaser.Geom.Rectangle(0, -extraTop, worldW, worldH + extraTop + 64);

    const cam = this.cameras.main;
    cam.setBounds(this.bounds.x, this.bounds.y, this.bounds.width, this.bounds.height);
    this.minZoom = Math.min(this.scale.width / this.bounds.width, this.scale.height / this.bounds.height);
    this.maxZoom = 1;
    this.initialZoom = this.minZoom * 6;
    this.setZoom(this.initialZoom);
    cam.centerOn(this.bounds.centerX, this.bounds.centerY);

    this.cursors = this.input.keyboard.createCursorKeys();

    // Molette : zoom
    this.input.on('wheel', (_p, _o, _dx, dy) => {
      this.zoomTween?.stop();
      this.zoomTween = null;
      const z = Phaser.Math.Clamp(cam.zoom * (dy > 0 ? 0.9 : 1.1), this.minZoom, this.maxZoom);
      this.setZoom(z);
    });

    // Espace : bascule entre le zoom initial et le zoom max, avec une transition.
    // Un nouvel appui pendant la transition repart dans l'autre sens.
    this.input.keyboard.addKey(Phaser.Input.Keyboard.KeyCodes.SPACE).on('down', () => {
      const current = this.zoomTween ? this.zoomTarget : cam.zoom;
      const atMax = Math.abs(current - this.maxZoom) < 1e-6;
      this.zoomTarget = atMax ? this.initialZoom : this.maxZoom;

      this.zoomTween?.stop();
      const state = { zoom: cam.zoom };
      this.zoomTween = this.tweens.add({
        targets: state,
        zoom: this.zoomTarget,
        duration: ZOOM_TRANSITION_MS,
        ease: 'Sine.easeInOut',
        onUpdate: () => this.setZoom(state.zoom),
        onComplete: () => (this.zoomTween = null),
      });
    });

    this.ready = true;
  }

  // Agrandit chaque tuile d'environ SEAM_OVERLAP_PX pixels écran de chaque côté :
  // le chevauchement reste constant visuellement quel que soit le zoom.
  setZoom(zoom) {
    this.cameras.main.setZoom(zoom);
    const overlap = 1 + (2 * SEAM_OVERLAP_PX) / zoom / this.mapTileWidth;
    const scale = overlap / TEXTURE_SCALE;
    for (const sprite of this.tileSprites) sprite.setScale(scale);
    this.updatePlayerTexture();
  }

  update(_time, delta) {
    if (!this.ready) return;
    const { left, right, up, down } = this.cursors;
    let dx = (right.isDown ? 1 : 0) - (left.isDown ? 1 : 0);
    let dy = (down.isDown ? 1 : 0) - (up.isDown ? 1 : 0);
    if (!dx && !dy) return;

    // L'image regarde vers la droite : on la retourne quand on va à gauche.
    if (dx) this.player.setFlipX(dx < 0);

    const len = Math.hypot(dx, dy);
    const step = (CHAR_SPEED * delta) / 1000;
    const x = this.player.x + (dx / len) * step;
    const y = this.player.y + (dy / len) * step;

    // On reste dans le losange de la map.
    const { u, v } = this.toMap(x, y);
    const pos = this.toWorld(
      Phaser.Math.Clamp(u, 0, this.mapSize.w),
      Phaser.Math.Clamp(v, 0, this.mapSize.h)
    );
    this.player.setPosition(pos.x, pos.y).setDepth(pos.y);
  }
}

new Phaser.Game({
  type: Phaser.AUTO,
  backgroundColor: '#000000',
  scale: { mode: Phaser.Scale.RESIZE, width: window.innerWidth, height: window.innerHeight },
  scene: MapScene,
});
