// =============================================================================
// postfx.js — the bodycam / white-phosphor night-vision look.
// One EffectComposer: RenderPass (draws the 3D scene) -> one custom ShaderPass
// that does, in order: fish-eye, chromatic aberration, night-vision grade,
// film grain, scanlines/wobble and vignette (+ panic, gas blur, alarm flash).
// =============================================================================
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { CFG } from './state.js';

const BodycamShader = {
  uniforms: {
    tDiffuse: { value: null },     // the rendered scene (filled in by ShaderPass)
    uTime: { value: 0 },
    uRes: { value: new THREE.Vector2(1, 1) },
    uPanic: { value: 0 },          // 0..1
    uPulse: { value: 0 },          // 0..1 heartbeat pulse
    uBlur: { value: 0 },           // 0..1 gas blur
    uFlash: { value: 0 },          // 0..1 red alarm flash
    uBarrel: { value: 0.25 },
    uGain: { value: 2.2 },
  },
  vertexShader: /* glsl */`
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
  `,
  fragmentShader: /* glsl */`
    uniform sampler2D tDiffuse;
    uniform float uTime, uPanic, uPulse, uBlur, uFlash, uBarrel, uGain;
    uniform vec2 uRes;
    varying vec2 vUv;

    // Cheap hash noise (0..1)
    float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }

    // Sample the scene; when gassed, average a few blurred taps.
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

    void main() {
      vec2 uv = vUv;

      // 5b) Tiny horizontal wobble (tape/sensor jitter), stronger when panicked
      uv.x += sin(uv.y * 42.0 + uTime * 6.0) * 0.0006 * (1.0 + uPanic * 3.0);

      // 1) Fish-eye barrel distortion. Samples are pushed outward with radius,
      //    so the edges bulge; anything outside the frame turns black.
      vec2 p = uv - 0.5;
      p.x *= uRes.x / uRes.y;                 // keep the curve round
      float r2 = dot(p, p);
      vec2 q = p * (1.0 + uBarrel * r2);
      q.x /= uRes.x / uRes.y;
      vec2 duv = q + 0.5;
      float inside = step(0.0, duv.x) * step(duv.x, 1.0) * step(0.0, duv.y) * step(duv.y, 1.0);
      // soften the frame edge a little
      vec2 edge = smoothstep(vec2(0.0), vec2(0.015), duv) * smoothstep(vec2(0.0), vec2(0.015), 1.0 - duv);
      float frame = inside * edge.x * edge.y;

      // 2) Chromatic aberration — grows towards the edges and with panic
      vec2 dir = duv - 0.5;
      float ca = (0.004 + uPanic * 0.008) * dot(dir, dir) * 4.0;
      vec3 col;
      col.r = sampleScene(duv + dir * ca).r;
      col.g = sampleScene(duv).g;
      col.b = sampleScene(duv - dir * ca).b;

      // 3) Night-vision grade: luminance -> gain -> soft tone curve -> phosphor
      float lum = dot(col, vec3(0.299, 0.587, 0.114)) * uGain;
      lum = 1.0 - exp(-lum * 1.6);            // soft shoulder, never clips hard
      vec3 phosphor = vec3(0.847, 1.0, 0.91); // ~#d8ffe8
      vec3 shadowTint = vec3(0.0, 0.035, 0.045);
      vec3 graded = phosphor * lum + shadowTint * (1.0 - lum);

      // Alarm: red wash on top of the image
      graded = mix(graded, vec3(1.0, 0.12, 0.1) * (0.25 + lum), uFlash * 0.6);

      // 4) Film grain — animated, a bit stronger in the dark and when panicked
      float n = hash(vUv * uRes + fract(uTime * 7.31) * 100.0) - 0.5;
      float grain = 0.12 * (1.0 + (1.0 - lum) * 0.6) * (1.0 + uPanic * 1.2);
      graded += n * grain;

      // 5) Scanlines (very subtle)
      graded *= 0.96 + 0.04 * sin(vUv.y * uRes.y * 3.14159);

      // 6) Vignette — strong, tighter with panic, pulses with the heartbeat
      float d = length(vUv - 0.5) * 1.414;
      float vigStrength = 0.9 + uPanic * 0.5 + uPulse * uPanic * 0.35;
      float vig = 1.0 - smoothstep(0.35 - uPanic * 0.1, 1.05, d) * vigStrength;
      graded *= clamp(vig, 0.0, 1.0);
      graded *= 1.0 + uPulse * uPanic * 0.12;  // faint brightness throb

      graded *= frame;
      // Linear -> display gamma
      gl_FragColor = vec4(pow(max(graded, 0.0), vec3(1.0 / 2.2)), 1.0);
    }
  `,
};

export class BodycamFX {
  constructor(renderer, scene, camera) {
    this.renderer = renderer;
    this.composer = new EffectComposer(renderer);
    this.composer.setPixelRatio(Math.min(window.devicePixelRatio, CFG.MAX_PIXEL_RATIO));
    this.composer.addPass(new RenderPass(scene, camera));
    this.pass = new ShaderPass(BodycamShader);
    this.composer.addPass(this.pass);
    this.u = this.pass.uniforms;
  }

  setSize(w, h) {
    this.composer.setSize(w, h);
    const pr = Math.min(window.devicePixelRatio, CFG.MAX_PIXEL_RATIO);
    this.u.uRes.value.set(w * pr, h * pr);
  }

  /** params: { time, panic, pulse, blur, flash } */
  render(dt, params) {
    this.u.uTime.value = params.time;
    this.u.uPanic.value = params.panic;
    this.u.uPulse.value = params.pulse;
    this.u.uBlur.value = params.blur;
    this.u.uFlash.value = params.flash;
    this.composer.render(dt);
  }
}
