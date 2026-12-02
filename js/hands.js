// =============================================================================
// hands.js — the Thief's visible hands (first-person "viewmodel").
// Built from simple primitives and attached to the camera:
//   * right hand holds the flashlight (the SpotLight comes out of its lens)
//   * left hand holds the documents, reaches out when grabbing a door
//   * both hands carry the gold bar (flashlight is put away)
// Hands sway, lag behind fast turns and bob with footsteps.
// =============================================================================
import * as THREE from 'three';
import { lerp, damp } from './state.js';

// Target poses in camera space: [x, y, z, rotX, rotY, rotZ]
const POSES = {
  right: {
    flash: [0.20, -0.21, -0.40, 0.04, 0.06, 0.0],
    heavy: [0.13, -0.31, -0.48, 0.45, 0.0, -0.25],
    down:  [0.26, -0.55, -0.30, 0.6, 0.0, 0.0],
  },
  left: {
    down:  [-0.26, -0.62, -0.32, 0.6, 0.0, 0.0],
    docs:  [-0.21, -0.25, -0.42, 0.55, -0.25, 0.25],
    reach: [-0.10, -0.13, -0.55, -0.05, 0.0, 0.15],
    heavy: [-0.13, -0.31, -0.48, 0.45, 0.0, 0.25],
  },
};

export class Hands {
  constructor(camera) {
    this.group = new THREE.Group();         // sways relative to the camera
    camera.add(this.group);

    const sleeveMat = new THREE.MeshStandardMaterial({ color: 0x55606a, roughness: 0.95 }); // grey-blue work jacket
    const gloveMat = new THREE.MeshStandardMaterial({ color: 0x2e2c2a, roughness: 0.75 });  // worn leather gloves
    const torchMat = new THREE.MeshStandardMaterial({ color: 0x1b1c1e, roughness: 0.4, metalness: 0.7 });
    this.lensMat = new THREE.MeshStandardMaterial({ color: 0x111111, emissive: 0xfff6e0, emissiveIntensity: 0 });

    const makeHand = (side) => {
      const s = side === 'left' ? -1 : 1;
      const root = new THREE.Group();          // origin = centre of the grip
      // Forearm (sleeve): runs back from the wrist and DOWN out of frame.
      const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.056, 0.46, 12), sleeveMat);
      arm.rotation.x = Math.PI / 2 + 0.32;     // +Y axis -> back (+Z) and down
      arm.rotation.z = -s * 0.1;
      arm.position.set(s * 0.025, -0.075, 0.27);
      root.add(arm);
      // Glove cuff at the wrist
      const cuff = new THREE.Mesh(new THREE.CylinderGeometry(0.043, 0.045, 0.05, 12), gloveMat);
      cuff.rotation.x = Math.PI / 2 + 0.32;
      cuff.position.set(s * 0.01, -0.012, 0.065);
      root.add(cuff);
      // Fist wrapped around the grip: back of hand, knuckle ridge, thumb on top
      const fist = new THREE.Mesh(new THREE.BoxGeometry(0.082, 0.06, 0.095), gloveMat);
      fist.position.set(s * 0.008, -0.004, 0.0);
      root.add(fist);
      const knuckles = new THREE.Mesh(new THREE.BoxGeometry(0.084, 0.022, 0.028), gloveMat);
      knuckles.position.set(s * 0.008, 0.026, -0.038); knuckles.rotation.x = 0.35;
      root.add(knuckles);
      const thumb = new THREE.Mesh(new THREE.BoxGeometry(0.024, 0.022, 0.065), gloveMat);
      thumb.position.set(-s * 0.03, 0.03, -0.012); thumb.rotation.set(0.1, s * 0.35, 0);
      root.add(thumb);
      root.traverse(o => { o.castShadow = false; o.receiveShadow = false; });
      this.group.add(root);
      return root;
    };

    this.right = makeHand('right');
    this.left = makeHand('left');

    // Flashlight in the right fist, pointing forward (-Z).
    this.torch = new THREE.Group();
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.019, 0.019, 0.17, 12), torchMat);
    body.rotation.x = Math.PI / 2; body.position.z = -0.03;
    const head = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.021, 0.05, 14), torchMat);
    head.rotation.x = Math.PI / 2; head.position.z = -0.13;
    const lens = new THREE.Mesh(new THREE.CircleGeometry(0.027, 14), this.lensMat);
    lens.position.z = -0.156; lens.rotation.y = Math.PI; // face forward
    this.torch.add(body, head, lens);
    this.torch.position.set(0, 0.0, -0.01);
    this.right.add(this.torch);
    this.lensAnchor = new THREE.Object3D();
    this.lensAnchor.position.set(0, 0.0, -0.18);
    this.right.add(this.lensAnchor);

    // Where held loot goes
    this.docsAnchor = new THREE.Object3D();
    this.docsAnchor.position.set(0.0, 0.04, -0.07);
    this.left.add(this.docsAnchor);
    this.heavyAnchor = new THREE.Object3D();
    this.heavyAnchor.position.set(0, -0.26, -0.5);
    this.group.add(this.heavyAnchor);

    // Smoothed pose state
    this.cur = { right: POSES.right.flash.slice(), left: POSES.left.down.slice() };
    this.sway = new THREE.Vector2();
  }

  /** Put a loot mesh into the hands. */
  hold(mesh, heavy) {
    mesh.removeFromParent();
    if (heavy) {
      this.heavyAnchor.add(mesh);
      mesh.position.set(0, 0.03, 0); mesh.rotation.set(0.15, 0, 0);
    } else {
      this.docsAnchor.add(mesh);
      mesh.position.set(0.03, 0.0, -0.02); mesh.rotation.set(0.2, 0.5, 0);
    }
    mesh.castShadow = false;
    mesh.scale.setScalar(heavy ? 1 : 0.7);   // folded papers, not a full sheet
  }

  /**
   * @param {object} s  { dt, time, bobPhase, bobAmp, lagYaw, lagPitch,
   *                      flashOn, heavy, docs, reaching, sprint, crouch, visible }
   */
  update(s) {
    const { dt } = s;
    const rTarget = s.heavy ? POSES.right.heavy : s.sprint ? POSES.right.down.map((v, i) => lerp(POSES.right.flash[i], v, 0.35)) : POSES.right.flash;
    const lTarget = s.heavy ? POSES.left.heavy : s.reaching ? POSES.left.reach : s.docs ? POSES.left.docs : POSES.left.down;
    const k = damp(10, dt);
    for (let i = 0; i < 6; i++) {
      this.cur.right[i] = lerp(this.cur.right[i], rTarget[i], k);
      this.cur.left[i] = lerp(this.cur.left[i], lTarget[i], k);
    }
    // Walk bob (figure-8) and idle breathing sway
    const ph = s.bobPhase * Math.PI * 2;
    const bx = Math.cos(ph * 0.5) * s.bobAmp * 0.9;
    const by = Math.abs(Math.sin(ph * 0.5)) * s.bobAmp * -0.8;
    const breathe = Math.sin(s.time * 1.6) * 0.004;
    const apply = (obj, p, sideSign) => {
      obj.position.set(p[0] + bx * sideSign, p[1] + by + breathe, p[2]);
      obj.rotation.set(p[3], p[4], p[5]);
    };
    apply(this.right, this.cur.right, 1);
    apply(this.left, this.cur.left, 1);
    // The whole rig lags behind fast turns (the flashlight trails the view).
    this.sway.x = lerp(this.sway.x, s.lagYaw, damp(12, dt));
    this.sway.y = lerp(this.sway.y, s.lagPitch, damp(12, dt));
    this.group.rotation.set(this.sway.y, this.sway.x, 0);
    this.group.position.y = s.crouch ? 0.01 : 0;

    this.torch.visible = !s.heavy;
    this.lensMat.emissiveIntensity = s.flashOn && !s.heavy ? 3 : 0;
    this.group.visible = s.visible !== false;
  }

  /** World-space position of the flashlight lens. */
  lensWorld(out) { return this.lensAnchor.getWorldPosition(out); }
}
