import { ViewPlugin, ViewUpdate, EditorView } from "@codemirror/view";
import type { Awareness } from "y-protocols/awareness";

type MouseState =
  | { mode: "pos"; pos: number; dx: number; dy: number }
  | { mode: "rel"; rx: number; ry: number };

export function liveMouseExtension(awareness: Awareness) {
  return ViewPlugin.fromClass(
    class {
      private overlay: HTMLElement;
      private cursors = new Map<number, HTMLElement>();
      private lastSent = 0;

      constructor(private view: EditorView) {
        this.overlay = document.createElement("div");
        this.overlay.className = "p2p-mouse-overlay";
        this.view.dom.appendChild(this.overlay);

        this.view.dom.addEventListener("mousemove", this.onMouseMove);
        this.view.dom.addEventListener("mouseleave", this.onMouseLeave);
        this.view.scrollDOM.addEventListener("scroll", this.renderCursors, { passive: true });
        awareness.on("change", this.renderCursors);
        this.renderCursors();
      }

      private onMouseMove = (e: MouseEvent) => {
        const now = performance.now();
        if (now - this.lastSent < 33) return;
        this.lastSent = now;

        const pos = this.view.posAtCoords({ x: e.clientX, y: e.clientY }, false);
        if (pos !== null) {
          const anchor = this.view.coordsAtPos(pos);
          if (anchor) {
            awareness.setLocalStateField("mouse", {
              mode: "pos",
              pos,
              dx: Math.round(e.clientX - anchor.left),
              dy: Math.round(e.clientY - anchor.top),
            } satisfies MouseState);
            return;
          }
        }

        const contentRect = this.view.contentDOM.getBoundingClientRect();
        if (contentRect.width > 0 && contentRect.height > 0) {
          awareness.setLocalStateField("mouse", {
            mode: "rel",
            rx: (e.clientX - contentRect.left) / contentRect.width,
            ry: (e.clientY - contentRect.top) / Math.max(1, contentRect.height),
          } satisfies MouseState);
        }
      };

      private onMouseLeave = () => {
        awareness.setLocalStateField("mouse", null);
      };

      private renderCursors = () => {
        const states = awareness.getStates();
        const activeIds = new Set<number>();
        const overlayRect = this.overlay.getBoundingClientRect();
        const contentRect = this.view.contentDOM.getBoundingClientRect();

        states.forEach((state, clientId) => {
          if (clientId === awareness.clientID || !state.mouse || !state.user) return;
          const m = state.mouse as MouseState;

          let x: number | null = null;
          let y: number | null = null;

          if (m.mode === "pos") {
            const clampedPos = Math.min(m.pos, this.view.state.doc.length);
            const coords = this.view.coordsAtPos(clampedPos);
            if (coords) {
              x = coords.left - overlayRect.left + m.dx;
              y = coords.top - overlayRect.top + m.dy;
            }
          } else if (m.mode === "rel" && contentRect.width > 0) {
            x = contentRect.left - overlayRect.left + m.rx * contentRect.width;
            y = contentRect.top - overlayRect.top + m.ry * Math.max(1, contentRect.height);
          }

          if (x === null || y === null) return;

          activeIds.add(clientId);
          let el = this.cursors.get(clientId);
          if (!el) {
            el = document.createElement("div");
            el.className = "p2p-mouse-cursor";

            const svgNS = "http://www.w3.org/2000/svg";
            const svg = document.createElementNS(svgNS, "svg");
            svg.setAttribute("width", "16");
            svg.setAttribute("height", "16");
            svg.setAttribute("viewBox", "0 0 16 16");

            const path = document.createElementNS(svgNS, "path");
            path.setAttribute("fill", "currentColor");
            path.setAttribute("stroke", "#000");
            path.setAttribute("stroke-opacity", "0.35");
            path.setAttribute("stroke-width", "0.8");
            path.setAttribute("d", "M1 1l5 13 2-5 5-2z");
            svg.appendChild(path);

            const label = document.createElement("span");
            label.className = "p2p-mouse-label";

            el.appendChild(svg);
            el.appendChild(label);
            this.overlay.appendChild(el);
            this.cursors.set(clientId, el);
          }

          const color = state.user.color || "#30bced";
          el.style.color = color;
          const label = el.querySelector(".p2p-mouse-label") as HTMLElement;
          label.textContent = state.user.name || "Peer";
          label.style.backgroundColor = color;
          el.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
        });

        for (const [id, el] of this.cursors.entries()) {
          if (!activeIds.has(id)) {
            el.remove();
            this.cursors.delete(id);
          }
        }
      };

      update(_update: ViewUpdate) {
        this.renderCursors();
      }

      destroy() {
        awareness.off("change", this.renderCursors);
        this.view.dom.removeEventListener("mousemove", this.onMouseMove);
        this.view.dom.removeEventListener("mouseleave", this.onMouseLeave);
        this.view.scrollDOM.removeEventListener("scroll", this.renderCursors);
        this.overlay.remove();
      }
    }
  );
}
