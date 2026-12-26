import { registerLyricBackground } from './lyric-bg.js';

// Each scene has its own composition; motion stays on CSS transform/opacity.
// Audio energy comes from the existing shared audio graph, with no extra loop.
const compositions = {
  particles: ['particle-haze', 'particle-grain', 'orbit-stars'],
  geometry: ['geo-grid', 'geo-disc', 'geo-frame', 'geo-triangle', 'geo-cross', 'geo-streak', 'geo-spark', 'geo-spark small'],
  silk: ['silk-halo', 'silk-ribbon ribbon-one', 'silk-ribbon ribbon-two', 'silk-ribbon ribbon-three', 'silk-thread', 'silk-dust'],
  orbital: ['orbit-stars', 'orbit-glow', 'orbit-ring ring-one', 'orbit-ring ring-two', 'orbit-ring ring-three', 'orbit-moon', 'orbit-trail'],
  paper: ['paper-grain', 'paper-sun', 'paper-ridge ridge-back', 'paper-ridge ridge-front', 'paper-line', 'paper-seal']
};

for (const [id, label] of [['particles', '粒子字幕'], ['geometry', '几何剧场'], ['silk', '流光绸缎'], ['orbital', '月影轨道'], ['paper', '纸上微光']]) {
  registerLyricBackground({
    id, label, preset: true,
    mount(el) {
      el.classList.add(`lb-${id}`);
      const panel = el.closest('#lyrics');
      if (panel) panel.dataset.atmosphere = id;
      const layer = document.createElement('div');
      layer.className = 'modern-atmosphere';
      layer.setAttribute('aria-hidden', 'true');
      compositions[id].forEach((className, i) => {
        const shape = document.createElement('div');
        shape.className = className;
        shape.style.setProperty('--i', i);
        layer.append(shape);
      });
      el.append(layer);
      return { destroy() {
        layer.remove(); el.classList.remove(`lb-${id}`);
        if (panel?.dataset.atmosphere === id) delete panel.dataset.atmosphere;
      } };
    },
    update(el, info) { el.style.setProperty('--lb-energy', Math.max(0, Math.min(1, info.energy || 0)).toFixed(3)); }
  });
}
