import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { SandboxEngineAdapter } from "../sandbox-client";

function disposeObject(root: THREE.Object3D): void {
  root.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (mesh.geometry) {
      mesh.geometry.dispose();
    }
    const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
    if (Array.isArray(material)) {
      for (const item of material) {
        item.dispose();
      }
    } else {
      material?.dispose();
    }
  });
}

export const threeEngine: SandboxEngineAdapter = {
  create(context) {
    const container = context.container;
    container.style.position = "relative";
    container.style.width = `${context.width}px`;
    container.style.height = `${context.height}px`;
    container.style.background = "transparent";
    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      preserveDrawingBuffer: true,
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(context.width, context.height);
    renderer.setClearColor(0x000000, 0);
    renderer.domElement.style.display = "block";
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(45, context.width / context.height, 0.1, 1000);
    camera.position.set(5, 4, 7);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.target.set(0, 0, 0);
    controls.update();

    // 会话内嵌三维画布位于 iframe 内，OrbitControls 默认吞掉 wheel 事件（preventDefault 缩放），
    // 导致鼠标悬停在三维图上时会话无法滚轮下滚。默认将非修饰键滚轮转交父页面滚动会话；
    // 按住 Ctrl / ⌘（含触控板捏合手势）时放行给 OrbitControls 缩放；放大弹窗内保留原生滚轮缩放。
    const forwardWheel = Boolean(context.forwardWheel);
    const onWheel = (event: WheelEvent): void => {
      if (event.ctrlKey || event.metaKey) {
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      window.parent.postMessage(
        {
          type: "wheel",
          deltaX: event.deltaX,
          deltaY: event.deltaY,
          deltaMode: event.deltaMode,
        },
        "*",
      );
    };
    if (forwardWheel) {
      window.addEventListener("wheel", onWheel, { capture: true, passive: false });
    }

    const ambient = new THREE.AmbientLight(0xffffff, 0.65);
    const hemisphere = new THREE.HemisphereLight(0xffffff, 0x334155, 0.9);
    const directional = new THREE.DirectionalLight(0xffffff, 1.6);
    directional.position.set(5, 8, 6);
    scene.add(ambient, hemisphere, directional);

    let disposed = false;
    let frameId = 0;
    const renderFrame = (): void => {
      if (disposed) {
        return;
      }
      controls.update();
      renderer.render(scene, camera);
      frameId = requestAnimationFrame(renderFrame);
    };
    renderFrame();
    controls.addEventListener("change", context.onChange);

    const renderSnapshot = (): string => {
      controls.update();
      renderer.render(scene, camera);
      const dataUrl = renderer.domElement.toDataURL("image/png");
      if (!dataUrl || dataUrl.length < 32) {
        throw new Error("Three.js 未生成画布快照");
      }
      return `<img class="visual-snapshot-img" alt="三维场景" src="${dataUrl}">`;
    };

    return {
      bindings: { THREE: { ...THREE, OrbitControls }, scene, camera, renderer, controls },
      snapshot() {
        return renderSnapshot();
      },
      afterExecute() {
        controls.update();
        renderer.render(scene, camera);
      },
      resize(width, height) {
        container.style.width = `${width}px`;
        container.style.height = `${height}px`;
        renderer.setSize(width, height);
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
        controls.update();
        renderer.render(scene, camera);
      },
      dispose() {
        disposed = true;
        cancelAnimationFrame(frameId);
        if (forwardWheel) {
          window.removeEventListener("wheel", onWheel, true);
        }
        controls.removeEventListener("change", context.onChange);
        controls.dispose();
        disposeObject(scene);
        renderer.dispose();
        renderer.forceContextLoss();
        container.replaceChildren();
      },
    };
  },
};
