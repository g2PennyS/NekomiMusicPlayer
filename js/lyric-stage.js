import {gameAppearanceMs,gameLayout,paintGameEcho} from './lyric-stage-game.js';
import {stageMotionState,applyStageMotion,paintGameFrame,applyGlyphMotion} from './lyric-stage-effects.js';
import J from './vendor/jizura/util.js';
import './vendor/jizura/decor.js';
import { drawParticleStage } from './lyric-particle-stage.js';
import { layoutLyricGlyphs } from './lyric-layout.js';
import { paintScannedGlyph } from './lyric-scan.js';
import { createCuePlan, findLyricIndex, buildSentenceTimeline, lyricRevealFills } from './lyric-timing.js';

// Playback follows audio time. The settings replay has a separate visual clock.
export class LyricStage {
  constructor(host, audio) {
    this.host = host;
    this.audio = audio;
    this.canvas = host.querySelector('canvas');
    this.ctx = this.canvas.getContext('2d');
    this.lines = [];
    this.sourceLines = [];
    this.index = -1;
    this.visible = false;
    this.raf = 0;
    this.entryReplay = null;
    this.fontRevision=0;
    this.fontRefresh=()=>{this.fontRevision++;this.geometry=null;this.planLine=null;this.refresh();};
    this.reduced = matchMedia('(prefers-reduced-motion: reduce)');
    this.observer = new ResizeObserver(() => this.refresh());
    this.observer.observe(host);
    this.lastFrameAt=0;
    this.forceFrame=true;
    this.tick = (now) => {
      this.raf = 0;
      if (!this.visible || document.hidden) return;
      if(this.forceFrame||now-this.lastFrameAt>=1000/60-1){
        this.forceFrame=false;this.lastFrameAt=now;this.draw();
      }
      if (this.entryReplay || (!audio.paused && !audio.ended)) this.raf = requestAnimationFrame(this.tick);
    };
    this.wake = () => { this.forceFrame=true;if (!this.raf && this.visible) this.raf = requestAnimationFrame(this.tick); };
    for (const event of ['play', 'pause', 'seeked', 'timeupdate', 'loadedmetadata']) audio.addEventListener(event, this.wake);
    audio.addEventListener('seeking', () => {
      this.entryReplay = null;
      this.wake();
    });
    document.addEventListener('visibilitychange', this.wake);
    this.reduced.addEventListener('change', () => this.refresh());
    this.themeObserver = new MutationObserver(() => this.refresh());
    this.themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class', 'data-theme', 'data-mode', 'data-lyfx'] });
    const panel = host.closest('#lyrics');
    if (panel) this.themeObserver.observe(panel, { attributes: true, attributeFilter: ['data-atmosphere'] });
    document.fonts.ready.then(this.fontRefresh);
    document.fonts.addEventListener('loadingdone',this.fontRefresh);
  }

  update(lines, index, visible) {
    this.sourceLines = lines;
    this.ensureTimeline();
    this.index = findLyricIndex(this.lines, this.audio.currentTime);
    this.visible = visible && this.lines.length > 0;
    this.host.classList.toggle('hidden', !this.visible);
    if (!this.visible) {
      this.entryReplay = null;
      cancelAnimationFrame(this.raf); this.raf = 0;
      return;
    }
    this.updateCaption();
    this.refresh();
  }

  ensureTimeline() {
    if(this.timelineSource===this.sourceLines&&Object.is(this.timelineDuration,this.audio.duration))return;
    this.lines=buildSentenceTimeline(this.sourceLines,this.audio.duration);
    this.timelineSource=this.sourceLines;this.timelineDuration=this.audio.duration;
    this.planLine=null;
  }

  updateCaption() {
    const lines=this.lines;
    const current = Math.max(0, this.index);
    this.host.setAttribute('aria-label', `当前歌词：${lines[current]?.text || ''}`);
    for (const [selector, offset] of [['.stage-prev', -1], ['.stage-next', 1]]) {
      const button = this.host.querySelector(selector);
      const i = current + offset;
      button.disabled = !lines[i];
      button.dataset.arg = String(i);
      if(lines[i])button.dataset.time=String(lines[i].t);else delete button.dataset.time;
      button.querySelector('b').textContent = lines[i]?.text || '';
    }
    this.host.querySelector('.stage-count').textContent = `${String(current + 1).padStart(2, '0')} / ${String(lines.length).padStart(2, '0')}`;
  }

  refresh() {
    if (!this.visible) return;
    this.colors = getComputedStyle(this.host);
    this.draw();
    this.lastFrameAt=performance.now();
    if(!this.audio.paused&&!this.audio.ended)this.wake();
  }

  replayEntrance() {
    const line = this.lines[this.index];
    if (!this.visible || !line || line.atomic || this.reduced.matches || !this.plan?.revealDuration) return false;
    this.entryReplay = { line, startedAt: performance.now() };
    this.refresh();
    this.wake();
    return true;
  }

  draw() {
    this.ensureTimeline();
    const { canvas, ctx, audio, lines } = this;
    const w = this.host.clientWidth, h = this.host.clientHeight;
    if (!w || !h || !lines.length) return;
    // CSS UI zoom is independent of devicePixelRatio. Include it when sizing
    // the backing store so enlarged canvas lyrics do not become blurry.
    const zoom=Math.max(.5,this.host.getBoundingClientRect().width/w);
    const dpr = Math.min(Math.max(1,(devicePixelRatio || 1)*zoom), 2);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    }
    // Clear the entire integer backing store before applying fractional DPI.
    // Clearing CSS bounds under a scaled transform leaves a partially cleared
    // last pixel row, which accumulates opacity even while audio is paused.
    ctx.setTransform(1,0,0,1,0,0);ctx.clearRect(0,0,canvas.width,canvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const actualIndex=findLyricIndex(lines,audio.currentTime);
    if(actualIndex!==this.index){this.index=actualIndex;this.updateCaption();}
    const i = Math.max(0, this.index), line = lines[i];
    const preview = this.index < 0;
    const audioElapsed = preview ? 0 : Math.max(0, audio.currentTime - line.t);
    const wordEnabled = false;
    const game = this.host.dataset.stageGame === '1' && !line.atomic;
    const requestedAppearanceMs = Number(this.host.dataset.appearanceMs ?? 800);
    const appearanceMs = line.atomic ? 0 : game
      ? gameAppearanceMs(line.end - line.t, requestedAppearanceMs)
      : requestedAppearanceMs;
    if (this.planLine !== line || this.planNext !== lines[i+1] || !Object.is(this.planDuration, audio.duration) || this.planAppearanceMs !== appearanceMs || this.planWordEnabled !== wordEnabled) {
      this.plan = createCuePlan(line, lines[i+1], audio.duration, appearanceMs, wordEnabled);
      this.planWordEnabled = wordEnabled;
      this.planAppearanceMs = appearanceMs;
      this.planLine = line; this.planNext = lines[i+1]; this.planDuration = audio.duration;
    }
    const { duration } = this.plan;
    let elapsed = audioElapsed;
    if (this.entryReplay) {
      const replayElapsed = (performance.now() - this.entryReplay.startedAt) / 1000;
      const replayDuration = Math.max(.6, this.plan.revealDuration);
      if (preview || this.entryReplay.line !== line || this.reduced.matches || !this.plan.revealDuration || replayElapsed >= replayDuration) {
        this.entryReplay = null;
      } else {
        elapsed = replayElapsed * this.plan.revealDuration / replayDuration;
      }
    }
    const motion = this.reduced.matches ? 0 : audioElapsed;
    const seed = J.sid(line.text + i), layout = i % 4;
    const cs = this.colors || getComputedStyle(this.host);
    const color = name => cs.getPropertyValue(name).trim();
    const accent = color('--accent'), fg = color('--text');
    const customStyle=this.host.dataset.stageStyle||'inherit';
    const treatment=customStyle==='inherit'?(document.documentElement.dataset.lyfx||''):customStyle;
    const effectName = line.atomic ? 'none' : this.host.dataset.stageMotion || 'none';
    // Only the plain entrance uses a text wipe. Named effects animate the whole line.
    const revealElapsed = effectName === 'none' ? elapsed : this.plan.revealDuration;
    const isolate = Boolean(this.entryReplay);
    const effects={w,h,motion:effectName,game,isolate,appearanceMs,index:i,reduced:this.reduced.matches,elapsed,duration};
    const state=stageMotionState(effects);
    const preferred = parseFloat(color('--fs-lyric-main')) || 17;
    const family = color('--lyric-font-family') || '"Microsoft YaHei UI", sans-serif';
    if(this.host.closest('#lyrics')?.dataset.atmosphere==='particles'){
      this.host.dataset.sentence=preview?'':line.text;
      this.host.dataset.totalGlyphs=String(this.plan.cues.length);
      this.host.dataset.lineIndex=String(this.index);
      this.host.dataset.timing='line';
      const stats=drawParticleStage(ctx,{w,h,time:audio.currentTime,elapsed,revealElapsed,plan:this.plan,index:i,preview,reduced:this.reduced.matches,family,preferred,fontRevision:this.fontRevision,effects,treatment,palette:{accent,white:fg,gold:color("--scene-secondary")||"#c59b57"}});
      this.host.dataset.revealed=String(stats?.revealed||0);
      return;
    }
    const geometryKey=`${w}/${h}/${preferred}/${family}/${layout}/${effects.game}/${this.fontRevision}`;
    if(this.geometryPlan!==this.plan||this.geometry?.key!==geometryKey){
      const fontScale=Math.max(.65,Math.min(1.8,preferred/17));
      this.geometry={...(effects.game?gameLayout(ctx,this.plan.cues,{w,h,preferred,family,index:i}):layoutLyricGlyphs(ctx,this.plan.cues,{maxWidth:w*.81,maxHeight:h*.55,preferredSize:Math.min(h*.16,w*.095,17*4.6)*fontScale,family})),key:geometryKey};
      this.geometryPlan=this.plan;
    }
    const {cells,width:textWidth,height:textHeight,fontSize:size}=this.geometry;
    const widths=cells.map(cell=>cell.width);
    const revealed=lyricRevealFills(this.plan,revealElapsed,widths,this.reduced.matches);
    const spread = Math.min(state.spread, w * .94 / Math.max(1, textWidth));

    const desiredCx = w * .5;
    const framePad=18+textHeight*.12;
    const minX=textWidth/2+framePad+6,maxX=w-minX;
    const cx=minX<=maxX?Math.max(minX,Math.min(maxX,desiredCx)):w*.5;
    const cy = h * .46;
    const box = { x0: cx - textWidth / 2, x1: cx + textWidth / 2, y0: cy - textHeight/2, y1: cy + textHeight/2 };
    box.cx = cx; box.cy = cy;
    const env = {
      W: w, H: h, ctx, lt: this.reduced.matches ? 2 : Math.max(.01, motion), ltb: motion * .25, pOut: 0,
      sc: { accent, accent2: fg, fg, ink: accent, dim: fg, sub: fg },
      line(points, col, lw, alpha) {
        ctx.save(); ctx.globalAlpha = alpha * .45; ctx.strokeStyle = col; ctx.lineWidth = lw;
        ctx.beginPath(); points.forEach(([x,y], n) => n ? ctx.lineTo(x,y) : ctx.moveTo(x,y)); ctx.stroke(); ctx.restore();
      },
      rect(x,y,rw,rh,col,alpha) { ctx.save(); ctx.globalAlpha = alpha * .14; ctx.fillStyle = col; ctx.fillRect(x,y,rw,rh); ctx.restore(); },
      circle(x,y,r,fill,stroke,lw,alpha) {
        ctx.save(); ctx.globalAlpha = alpha * .22; ctx.beginPath(); ctx.arc(x,y,r,0,J.TAU);
        if(fill){ctx.fillStyle=fill;ctx.fill();} if(stroke){ctx.strokeStyle=stroke;ctx.lineWidth=lw;ctx.stroke();} ctx.restore();
      },
      poly(points,col,alpha) { ctx.save();ctx.globalAlpha=alpha*.18;ctx.fillStyle=col;ctx.beginPath();points.forEach(([x,y],n)=>n?ctx.lineTo(x,y):ctx.moveTo(x,y));ctx.closePath();ctx.fill();ctx.restore(); }
    };
    J.DECOR.shapes.draw(env, box, { seed, n: 8 });
    if(box.y0-framePad>=12&&box.y1+framePad<h-30)J.DECOR.brackets.draw(env, box, {});
    this.host.dataset.revealed=String(preview?0:revealed.filter(value=>value>=1).length);
    this.host.dataset.totalGlyphs=String(this.plan.cues.length);
    this.host.dataset.rows=String(this.geometry.rows);
    this.host.dataset.sentence=preview?'':line.text;
    this.host.dataset.lineIndex=String(this.index);
    this.host.dataset.timing='line';
    ctx.save();ctx.translate(cx,cy);
    if(game&&!isolate)paintGameFrame(ctx,{width:textWidth,height:textHeight,elapsed,reduced:this.reduced.matches,accent});
    applyStageMotion(ctx,state);
    if(game&&!isolate&&!preview)paintGameEcho(ctx,this.plan.cues,cells,{elapsed,duration,family,accent,fg,reduced:this.reduced.matches,width:textWidth,height:textHeight});

    ctx.textBaseline='middle';ctx.font=`850 ${size}px ${family}`;
    for(let n=0;n<this.plan.cues.length;n++){
        const cue=this.plan.cues[n],g=cue.text,cell=cells[n],gw=cell.width;
        if(!preview && revealed[n]>0){
          ctx.save();ctx.translate(cell.x*spread,cell.y);ctx.rotate(cell.angle||0);ctx.font=`850 ${cell.s}px ${family}`;applyGlyphMotion(ctx,state,n,this.plan.cues.length,cell.s);
          ctx.globalAlpha=state.alpha;ctx.textAlign='center';
          if(treatment==='neon'){ctx.shadowColor=accent;ctx.shadowBlur=size*.18;}
          if(treatment==='shadow'){ctx.shadowColor=accent;ctx.shadowOffsetX=3;ctx.shadowOffsetY=3;}
          paintScannedGlyph(ctx,g,gw,cell.s,{base:treatment==='duotone'&&n%4<2?accent:fg,accent,reveal:revealed[n],outline:treatment==='outline',marker:treatment==='marker'});
          ctx.restore();
        }
    }
    ctx.restore();
    // A quiet time indicator, driven by actual line duration rather than a looping effect.
    ctx.fillStyle = accent;ctx.globalAlpha=.5;
    ctx.fillRect(w*.12,h*.74,w*.76*J.clamp(audioElapsed/duration),1);
    ctx.globalAlpha=1;
  }
}
