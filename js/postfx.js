// =============================================================================
// postfx.js — the bodycam look, in two vision modes.
//
// Pipeline (EffectComposer):
//   RenderPass        draws the 3D scene (linear HDR, half-float)
//   MeterPass         shrinks the frame to 16x16 and reads it back a few times
//                     a second -> average brightness for AUTO-EXPOSURE
//   MotionBlurPass    blends each frame with the previous one, more when the
//                     camera turns fast (slight, realistic shutter blur)
//   BodycamPass       one shader that does, depending on uMode:
//     NIGHT VISION (0): fish-eye, chromatic aberration, luminance x gain,
//                       white-phosphor tint, grain, scanlines, strong vignette
//     COLOR (1):        mild lens distortion, exposure, filmic tone curve,
//                       realistic colour, sensor noise that grows in the dark
//                       (and with the exposure "gain"), softer vignette
//   Both: panic pulse, gas blur, alarm flash, mode-switch static.
// =============================================================================
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { damp } from './state.js';

const FULLSCREEN_VERT = /* glsl */`
  varying vec2 vUv;
  void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
`;

// -----------------------------------------------------------------------------
// MeterPass: measures scene brightness without changing the image.
// -----------------------------------------------------------------------------
class MeterPass extends Pass {
  constructor() {
    super();
    this.needsSwap = false;
    this.size = 16;
    this.rt = new THREE.WebGLRenderTarget(this.size, this.size, { type: THREE.UnsignedByteType });
    this.pixels = new Uint8Array(this.size * this.size * 4);
    this.quad = new FullScreenQuad(new THREE.ShaderMaterial({
      uniforms: { tDiffuse: { value: null } },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: /* glsl */`
        uniform sampler2D tDiffuse; varying vec2 vUv;
        void main() {
          // 4 taps per output pixel, luminance stored as sqrt(lum/4) for precision in the darks
          vec2 o = vec2(1.0 / 64.0);
          float l = 0.0;
          l += dot(texture2D(tDiffuse, vUv + vec2(-o.x, -o.y)).rgb, vec3(0.2126, 0.7152, 0.0722));
          l += dot(texture2D(tDiffuse, vUv + vec2( o.x, -o.y)).rgb, vec3(0.2126, 0.7152, 0.0722));
          l += dot(texture2D(tDiffuse, vUv + vec2(-o.x,  o.y)).rgb, vec3(0.2126, 0.7152, 0.0722));
          l += dot(texture2D(tDiffuse, vUv + vec2( o.x,  o.y)).rgb, vec3(0.2126, 0.7152, 0.0722));
          gl_FragColor = vec4(vec3(sqrt(clamp(l * 0.25 / 4.0, 0.0, 1.0))), 1.0);
        }`,
    }));
    this.frame = 0;
    this.avg = 0.05;   // average scene luminance (linear)
  }
  render(renderer, writeBuffer, readBuffer) {
    if (++this.frame % 5 !== 0) return;  // read back ~12x/sec only
    this.quad.material.uniforms.tDiffuse.value = readBuffer.texture;
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(this.rt);
    this.quad.render(renderer);
    renderer.readRenderTargetPixels(this.rt, 0, 0, this.size, this.size, this.pixels);
    renderer.setRenderTarget(prev);
    // Centre-weighted LOG average (geometric mean), like a real camera's
    // meter: one blinding hotspot can't crush the whole room to black.
    let sum = 0, wsum = 0;
    const n = this.size, c = (n - 1) / 2;
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      const v = this.pixels[(y * n + x) * 4] / 255;
      const lum = Math.min(v * v * 4, 1.5);
      const w = 1 / (1 + ((x - c) ** 2 + (y - c) ** 2) / 20);
      sum += Math.log(lum + 0.002) * w; wsum += w;
    }
    this.avg = Math.exp(sum / wsum);
  }
  dispose() { this.rt.dispose(); this.quad.dispose(); }
}

// -----------------------------------------------------------------------------
// MotionBlurPass: out = mix(current, previous, amount). Ping-pong targets.
// -----------------------------------------------------------------------------
class MotionBlurPass extends Pass {
  constructor() {
    super();
    const opts = { type: THREE.HalfFloatType };
    this.rtA = new THREE.WebGLRenderTarget(1, 1, opts);
    this.rtB = new THREE.WebGLRenderTarget(1, 1, opts);
    this.amount = 0;
    this.blend = new FullScreenQuad(new THREE.ShaderMaterial({
      uniforms: { tNew: { value: null }, tOld: { value: null }, uAmount: { value: 0 } },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: /* glsl */`
        uniform sampler2D tNew, tOld; uniform float uAmount; varying vec2 vUv;
        void main() { gl_FragColor = mix(texture2D(tNew, vUv), texture2D(tOld, vUv), uAmount); }`,
    }));
    this.copy = new FullScreenQuad(new THREE.ShaderMaterial({
      uniforms: { tDiffuse: { value: null } },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: `uniform sampler2D tDiffuse; varying vec2 vUv; void main(){ gl_FragColor = texture2D(tDiffuse, vUv); }`,
    }));
  }
  setSize(w, h) { this.rtA.setSize(w, h); this.rtB.setSize(w, h); }
  render(renderer, writeBuffer, readBuffer) {
    const u = this.blend.material.uniforms;
    u.tNew.value = readBuffer.texture;
    u.tOld.value = this.rtB.texture;
    u.uAmount.value = this.amount;
    renderer.setRenderTarget(this.rtA);
    this.blend.render(renderer);
    this.copy.material.uniforms.tDiffuse.value = this.rtA.texture;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.copy.render(renderer);
    [this.rtA, this.rtB] = [this.rtB, this.rtA]; // this frame becomes "previous"
  }
  dispose() { this.rtA.dispose(); this.rtB.dispose(); this.blend.dispose(); this.copy.dispose(); }
}

// -----------------------------------------------------------------------------
// The bodycam shader (both vision modes).
// -----------------------------------------------------------------------------
const BodycamShader = {
  uniforms: {
    tDiffuse: { value: null },
    uTime: { value: 0 },
    uRes: { value: new THREE.Vector2(1, 1) },
    uMode: { value: 0 },        // 0 = night vision, 1 = colour
    uExposure: { value: 1 },    // colour mode auto-exposure
    uPanic: { value: 0 },
    uPulse: { value: 0 },
    uBlur: { value: 0 },        // gas
    uFlash: { value: 0 },       // alarm
    uStatic: { value: 0 },      // mode-switch / battery-dying interference
    uGain: { value: 2.2 },      // night-vision gain
    uBlackout: { value: 0 },    // 0..1 collapsing from panic: the world closes in
  },
  vertexShader: FULLSCREEN_VERT,
  fragmentShader: /* glsl */`
    uniform sampler2D tDiffuse;
    uniform float uTime, uMode, uExposure, uPanic, uPulse, uBlur, uFlash, uStatic, uGain, uBlackout;
    uniform vec2 uRes;
    varying vec2 vUv;

    float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }

    vec3 sampleScene(vec2 uv) {
      vec3 c = texture2D(tDiffuse, uv).rgb;
      if (uBlur > 0.001) {
        float r = 0.012 * uBlur;
        c += texture2D(tDiffuse, uv + vec2( r, 0.0)).rgb;
        c += texture2D(tDiffuse, uv + vec2(-r, 0.0)).rgb;
        c += texture2D(tDiffuse, uv + vec2(0.0,  r)).rgb;
        c += texture2D(tDiffuse, uv + vec2(0.0, -r)).rgb;
        c /= 5.0;
      }
      return c;
    }

    // Filmic curve (ACES approximation by K. Narkowicz)
    vec3 aces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }

    void main() {
      bool nv = uMode < 0.5;
      vec2 uv = vUv;

      // Horizontal wobble (tape/sensor jitter): NV only, plus interference
      float wob = (nv ? 0.0006 * (1.0 + uPanic * 3.0) : 0.0002 * uPanic) + uStatic * 0.01;
      uv.x += sin(uv.y * 42.0 + uTime * 6.0) * wob;

      // Lens distortion: strong fish-eye in NV, mild wide-angle barrel in colour
      float barrel = nv ? 0.25 : 0.12;
      vec2 p = uv - 0.5;
      p.x *= uRes.x / uRes.y;
      float r2 = dot(p, p);
      vec2 q = p * (1.0 + barrel * r2);
      q.x /= uRes.x / uRes.y;
      vec2 duv = q + 0.5;
      float inside = step(0.0, duv.x) * step(duv.x, 1.0) * step(0.0, duv.y) * step(duv.y, 1.0);
      vec2 edge = smoothstep(vec2(0.0), vec2(0.015), duv) * smoothstep(vec2(0.0), vec2(0.015), 1.0 - duv);
      float frame = inside * edge.x * edge.y;

      // Chromatic aberration toward the edges (smaller in colour mode)
      vec2 dir = duv - 0.5;
      float ca = ((nv ? 0.004 : 0.0025) + uPanic * 0.008) * dot(dir, dir) * 4.0;
      vec3 col;
      col.r = sampleScene(duv + dir * ca).r;
      col.g = sampleScene(duv).g;
      col.b = sampleScene(duv - dir * ca).b;

      vec2 px = vUv * uRes;
      float t = fract(uTime * 7.31) * 100.0;
      vec3 graded;
      float lum;

      if (nv) {
        // ---- NIGHT VISION: luminance -> gain -> soft shoulder -> phosphor ----
        lum = dot(col, vec3(0.299, 0.587, 0.114)) * uGain;
        lum = 1.0 - exp(-lum * 1.6);
        vec3 phosphor = vec3(0.847, 1.0, 0.91);         // ~#d8ffe8
        graded = phosphor * lum + vec3(0.0, 0.035, 0.045) * (1.0 - lum);
        graded = mix(graded, vec3(1.0, 0.12, 0.1) * (0.25 + lum), uFlash * 0.6);
        float n = hash(px + t) - 0.5;
        graded += n * 0.12 * (1.0 + (1.0 - lum) * 0.6) * (1.0 + uPanic * 1.2);
        graded *= 0.96 + 0.04 * sin(vUv.y * uRes.y * 3.14159);  // scanlines
      } else {
        // ---- COLOUR: exposure -> filmic curve -> mild bodycam grade ----
        vec3 c = aces(col * uExposure);
        lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
        c = mix(vec3(lum), c, 0.88);                     // cheap sensors are a bit flat
        c = c * 0.97 + vec3(0.006, 0.010, 0.014);         // lifted, slightly cool blacks
        c = mix(c, vec3(1.0, 0.1, 0.08) * (0.3 + lum), uFlash * 0.45);
        // Sensor noise: luma + chroma, grows in the dark and with exposure gain
        float dark = 1.0 - smoothstep(0.0, 0.4, lum);
        float gain = clamp((uExposure - 1.0) / 10.0, 0.0, 1.0);
        float amt = (0.012 + 0.06 * dark) * (0.35 + gain * 1.2) * (1.0 + uPanic * 0.8);
        vec3 chroma = vec3(hash(px + t + 1.7), hash(px + t + 4.1), hash(px + t + 7.3)) - 0.5;
        c += (hash(px + t) - 0.5) * amt * 1.4 + chroma * amt;
        graded = c;
      }

      // Vignette — tighter with panic, pulses with the heartbeat
      float d = length(vUv - 0.5) * 1.414;
      float vigStrength = (nv ? 0.9 : 0.6) + uPanic * 0.5 + uPulse * uPanic * 0.35;
      float vig = 1.0 - smoothstep(0.35 - uPanic * 0.1, 1.05, d) * vigStrength;
      graded *= clamp(vig, 0.0, 1.0);
      graded *= 1.0 + uPulse * uPanic * 0.12;
      // Collapse: tunnel vision closing in, throbbing with the heartbeat
      if (uBlackout > 0.001) {
        float tunnel = smoothstep(0.75 - uBlackout * 0.6 + uPulse * 0.06, 0.15, d);
        graded *= mix(1.0, tunnel * (1.0 - uBlackout * 0.5), uBlackout);
      }

      // Interference static (mode switch, dying battery)
      if (uStatic > 0.001) {
        float band = step(0.7, hash(vec2(floor(vUv.y * 40.0), floor(uTime * 30.0))));
        float s = hash(px + t * 3.0);
        graded = mix(graded, vec3(s) * (nv ? vec3(0.85, 1.0, 0.9) : vec3(1.0)), uStatic * (0.6 + 0.4 * band));
      }

      graded *= frame;
      gl_FragColor = vec4(pow(max(graded, 0.0), vec3(1.0 / 2.2)), 1.0);
    }
  `,
};

export class BodycamFX {
  constructor(renderer, scene, camera) {
    this.renderer = renderer;
    this.scene = scene; this.camera = camera;
    this.composer = new EffectComposer(renderer);
    this.composer.addPass(new RenderPass(scene, camera));
    this.meter = new MeterPass();
    this.composer.addPass(this.meter);
    this.blur = new MotionBlurPass();
    this.composer.addPass(this.blur);
    this.pass = new ShaderPass(BodycamShader);
    this.composer.addPass(this.pass);
    this.u = this.pass.uniforms;
    this.logExposure = 0;       // log2 of current exposure (adapts slowly)
    this.pixelRatio = 1;
  }

  setPixelRatio(pr) { this.pixelRatio = pr; this.composer.setPixelRatio(pr); }

  /**
   * Ground-truth ambient occlusion (HIGH quality): contact shadows where
   * walls meet floors, under furniture, in corners. `hide` lists transparent
   * meshes (the torch cone) that must not write into the AO depth pass.
   */
  setAO(on, hide = []) {
    if (on && !this.ao) {
      const size = this.renderer.getDrawingBufferSize(new THREE.Vector2());
      const ao = new GTAOPass(this.scene, this.camera, size.x, size.y);
      ao.updateGtaoMaterial({ radius: 0.6, distanceExponent: 1.5, thickness: 1.0, scale: 1.0, samples: 12 });
      ao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 6, rings: 2, samples: 12 });
      ao.blendIntensity = 0.85;
      const render = ao.render.bind(ao);
      ao.render = (...args) => {
        const was = this.aoHide.map(o => o.visible);
        this.aoHide.forEach(o => { o.visible = false; });
        // GTAO draws its depth/normal pre-pass itself; restore visibility before the blend.
        const restore = ao.restoreVisibility.bind(ao);
        ao.restoreVisibility = () => { restore(); this.aoHide.forEach((o, i) => { o.visible = was[i]; }); };
        render(...args);
        ao.restoreVisibility = restore;
      };
      this.ao = ao;
      this.composer.insertPass(ao, 1);
    }
    this.aoHide = hide;
    if (this.ao) this.ao.enabled = !!on;
  }

  setSize(w, h) {
    this.composer.setPixelRatio(this.pixelRatio);
    this.composer.setSize(w, h);
    this.u.uRes.value.set(w * this.pixelRatio, h * this.pixelRatio);
  }

  /** Current exposure multiplier (colour mode). */
  get exposure() { return Math.pow(2, this.logExposure); }

  /**
   * params: { time, mode (0 NV / 1 colour), panic, pulse, blur, flash,
   *           static, motion (0..1 camera turn speed), motionBlur (bool) }
   */
  render(dt, params) {
    // ---- Auto-exposure: aim the average at mid-grey, adapting slowly.
    // Eyes/cameras recover from bright light faster than they adjust to dark.
    const target = Math.log2(Math.min(16, Math.max(0.5, 0.11 / Math.max(this.meter.avg, 1e-4))));
    const rate = target < this.logExposure ? 2.2 : 0.6;
    this.logExposure += (target - this.logExposure) * damp(rate, dt);

    this.blur.amount = params.motionBlur ? Math.min(0.55, params.motion * (params.mode ? 0.6 : 0.4)) : 0;

    const u = this.u;
    u.uTime.value = params.time;
    u.uMode.value = params.mode;
    u.uExposure.value = this.exposure;
    u.uPanic.value = params.panic;
    u.uPulse.value = params.pulse;
    u.uBlur.value = params.blur;
    u.uFlash.value = params.flash;
    u.uStatic.value = params.static || 0;
    u.uBlackout.value = params.blackout || 0;
    this.composer.render(dt);
  }
}
