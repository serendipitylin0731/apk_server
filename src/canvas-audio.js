module.exports = function audio(env) {
  'use strict';
  const { api, unsupported } = env;
  let track, unlocked = false, effectBuffers = new Map();
  const playing = new Set();
  const sound = async id => {
    const file = env.data.resources[id];
    const bytes = await env.asset(file);
    return 'data:audio/' + (file.endsWith('.mp3') ? 'mpeg' : 'wav') + ';base64,' + env.encode(bytes);
  };
  function playTrack() {
    const t = track;
    if (!unlocked || !t || !t.playing || env.hidden()) return;
    if (t.player.src) { t.player.play().catch(() => {}); return; }
    if (!t.loading) {
      t.loading = sound(t.id).then(src => {
        if (track === t) { t.player.src = src; playTrack(); }
      }).catch(() => { t.loading = null; });
    }
  }
  env.unlockAudio = () => { unlocked = true; playTrack(); };
  const stopEffects = () => { for (const p of playing) p.pause(); playing.clear(); };
  env.stopAudio = () => {
    unlocked = false;
    stopEffects();
    if (track) { track.player.pause(); track = null; }
  };
  api('SoundPool$Builder AudioAttributes$Builder AudioFocusRequest$Builder AudioManager SoundPool MediaPlayer',
    (o, name, [x, y], m, type) => {
      switch (name) {
        case '<init>':
        case 'setUsage':
        case 'setContentType':
        case 'setMaxStreams':
        case 'setAudioAttributes':
        case 'setOnAudioFocusChangeListener':
        case 'build': return o;
        case 'requestAudioFocus':
        case 'abandonAudioFocus':
        case 'abandonAudioFocusRequest': return 1;
        case 'create': return track = { player: new Audio(), id: y };
        case 'setLooping': o.player.loop = !!x; return;
        case 'setVolume': o.player.volume = Math.min(1, Math.max(0, x)); return;
        case 'isPlaying': return o.playing;
        case 'start': o.playing = true; playTrack(); return;
        case 'pause': o.playing = false; o.player.pause(); return;
        case 'load': return y;
        case 'play':
          if (!unlocked || env.hidden()) return 0;
          if (!effectBuffers.has(x)) effectBuffers.set(x, sound(x));
          effectBuffers.get(x).then(src => {
            if (env.hidden()) return;
            if (playing.size >= 5) {
              const first = playing.values().next().value;
              first.pause(); playing.delete(first);
            }
            const p = new Audio(src);
            p.volume = Math.max(0, Math.min(1, y));
            p.onended = p.onerror = () => playing.delete(p);
            playing.add(p);
            p.play().catch(() => playing.delete(p));
          }).catch(() => effectBuffers.delete(x));
          return 1;
        case 'autoPause': stopEffects(); return;
        case 'release':
          if (o.player) { o.player.pause(); track = null; }
          else { stopEffects(); effectBuffers.clear(); }
          return;
        default: unsupported(type, name);
      }
    });
};
