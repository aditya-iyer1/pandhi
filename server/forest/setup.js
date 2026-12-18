const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const revision = 'a739ccac37516b047c14f38d4989cf1f55e838ed';
const source = `https://codeload.github.com/ahrdevelopers/fireboy-and-watergirl-1-forest-temple/tar.gz/${revision}`;
const checksum = '2555dd30b41e98c3213bfea1509f8095a83de27eb9e6630d2cf2bf74324de961';
const build = path.join(__dirname, '..', '.forest-build');
const engine = 'fireboy-and-watergirl-forest-temple.min.js';
const marker = 'puffage-forest-v7';

async function setup() {
  if ((await fs.readFile(path.join(build, '.ready'), 'utf8').catch(() => '')) === marker) return;
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'puffage-forest-'));
  try {
    const response = await fetch(source, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`Forest Temple download returned HTTP ${response.status}`);
    const archive = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(archive).digest('hex') !== checksum) {
      throw new Error('Forest Temple archive checksum mismatch');
    }
    const archivePath = path.join(workspace, 'source.tar.gz');
    await fs.writeFile(archivePath, archive);
    execFileSync('tar', ['-xzf', archivePath, '--strip-components=1', '-C', workspace]);
    const changes = [
      ['resolution:window.devicePixelRatio,enableDebug:', 'resolution:1,preserveDrawingBuffer:!0,enableDebug:'],
      ['devSkipAds:!1,simulateCordova:', 'devSkipAds:!0,simulateCordova:'],
      ['d.prototype.start=function(a){if(this.game=a,!this.game.config.devSkipAds)return this.provider=new e.GameDistribution',
        'd.prototype.start=function(a){if(this.game=a,this.game.config.devSkipAds){return e.adWrapper.setAdProvider({setManager:function(){},preloadAd:function(){},adAvailable:function(){return false}})}return this.provider=new e.GameDistribution'],
      ['k=new g.Game(i),g.Device.whenReady', 'k=new g.Game(i),window.PuffageForest.attach(k),g.Device.whenReady'],
      ['if(!this.dying)return this.dying=!0,_.delay(this._doKill,0)',
        'if(!this.dying)return this.dying=!0,window.PuffageForest.death(this.game.level.levelData.id,this.char),_.delay(this._doKill,0)'],
      ['this.game.progress.update(this.levelState),this.menu=', 'this.game.progress.update(this.levelState),window.PuffageForest.complete(this.levelState),this.menu='],
      [/f\.prototype\.setStorageAdapter=function\(\)\{.*?\},f\.prototype\.loadSettings=/,
        'f.prototype.setStorageAdapter=function(){this.game.storage.setAdapter(window.PuffageForest.storage);return Promise.resolve()},f.prototype.loadSettings='],
      // Replace the publisher's ad splash with the original in-game menu.
      [/i\.SplashLoader\.getInstance\(\{gameId:this\.GAME_DISTRIBUTION_ID,.*?\.then\(function\(\)\{return console\.log\("Splash Loaded"\)\}\)/, 'Promise.resolve()'],
      [/f\.SplashLoader\.getInstance\(\)\.setButtonCallback\(function\(a\)\{.*?\}\}\(this\)\),this\.loadAssets\(\)/, 'this.loadAssets()'],
      ['g.prototype.preload=function(){return console.log("Loading"),this.game.load.onFileComplete.add(this.onFileComplete),this.game.load.onLoadComplete.add(this.onLoadComplete)',
        'g.prototype.preload=function(){return console.log("Loading"),this.game.load.onLoadComplete.addOnce(this.onLoadComplete,this)'],
      ['return f.SplashLoader.getInstance().setLoadProgress(a)', 'return a'],
      ['return f.SplashLoader.getInstance().setLoadProgress(100)', 'return this.startGame()'],
      [/b\.outGoingLinksAllowed=function\(\)\{[^}]+\}/, 'b.outGoingLinksAllowed=function(){return false}'],
      ['j=this.game.getStoreObjects(),j.length>0', 'j=[],j.length>0'],
      // The bundled seedrandom library used eval("this") to get the global object.
      ['i=eval("this"),j=256', 'i=globalThis,j=256'],
    ];
    let code = await fs.readFile(path.join(workspace, engine), 'utf8');
    for (const [before, after] of changes) {
      const matches = typeof before === 'string' ? code.split(before).length - 1 : [...code.matchAll(new RegExp(before, 'g'))].length;
      if (matches !== 1) throw new Error('Forest Temple compatibility patch did not match the pinned engine');
      code = code.replace(before, after);
    }

    await fs.mkdir(build, { recursive: true });
    for (const name of ['assets', 'data', 'bower_components', 'version.js', 'game.json']) {
      await fs.cp(path.join(workspace, name), path.join(build, name), { recursive: true });
    }
    await fs.writeFile(path.join(build, 'engine.js'), code);
    await fs.writeFile(path.join(build, '.ready'), marker);
    console.log('Forest Temple runtime prepared.');
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
}

setup().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
