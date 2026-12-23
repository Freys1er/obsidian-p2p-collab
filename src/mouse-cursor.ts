import { ViewPlugin, ViewUpdate, EditorView } from "@codemirror/view";

export type MouseState =
  | { mode: "pos"; pos: number; dx: number; dy: number }
  | { mode: "rel"; rx: number; ry: number };

export interface RemoteMousePayload {
  senderId: string;
  name: string;
  color: string;
  mouse: MouseState | null;
}

export interface MouseChannel {
  send: (mouse: MouseState | null) => void;
  subscribe: (cb: (payload: RemoteMousePayload) => void) => () => void;
}

function createCursorElement(): HTMLElement {
  const el = document.createElement("div");
  el.className = "p2p-mouse-cursor";

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("viewBox", "0 0 16 16");

  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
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
  return el;
}

export function liveMouseExtension(channel: MouseChannel) {
  return ViewPlugin.fromClass(
    class {
      private overlay: HTMLElement;
      private cursors = new Map<
        string,
        { el: HTMLElement; label: HTMLElement; data: RemoteMousePayload; seenAt: number }
      >();
      private lastSent = 0;
      private lastX = -999;
      private lastY = -999;
      private rafId: number | null = null;
      private sweepTimer: number;
      private unsubscribe: () => void;

      constructor(private view: EditorView) {
        this.overlay = document.createElement("div");
        this.overlay.className = "p2p-mouse-overlay";
        this.view.dom.appendChild(this.overlay);

        this.view.dom.addEventListener("mousemove", this.onMouseMove, { passive: true });
        this.view.dom.addEventListener("mouseleave", this.onMouseLeave, { passive: true });
        this.view.scrollDOM.addEventListener("scroll", this.scheduleRender, { passive: true });

        this.unsubscribe = channel.subscribe(this.onRemoteMouse);
        this.sweepTimer = window.setInterval(this.sweepStale, 2000);
      }

      private onMouseMove = (e: MouseEvent) => {
        const now = performance.now();
        if (now - this.lastSent < 50) return;
        if (Math.hypot(e.clientX - this.lastX, e.clientY - this.lastY) < 3) return;
        this.lastSent = now;
        this.lastX = e.clientX;
        this.lastY = e.clientY;

        const pos = this.view.posAtCoords({ x: e.clientX, y: e.clientY }, false);
        if (pos !== null) {
          const anchor = this.view.coordsAtPos(pos);
          if (anchor) {
            channel.send({
              mode: "pos",
              pos,
              dx: Math.round(e.clientX - anchor.left),
              dy: Math.round(e.clientY - anchor.top),
            });
            return;
          }
        }

        const contentRect = this.view.contentDOM.getBoundingClientRect();
        if (contentRect.width > 0 && contentRect.height > 0) {
          channel.send({
            mode: "rel",
            rx: (e.clientX - contentRect.left) / contentRect.width,
            ry: (e.clientY - contentRect.top) / Math.max(1, contentRect.height),
          });
        }
      };

      private onMouseLeave = () => {
        this.lastX = -999;
        this.lastY = -999;
        channel.send(null);
      };

      private onRemoteMouse = (payload: RemoteMousePayload) => {
        if (!payload.mouse) {
          const existing = this.cursors.get(payload.senderId);
          if (existing) {
            existing.el.remove();
            this.cursors.delete(payload.senderId);
          }
          return;
        }
        let entry = this.cursors.get(payload.senderId);
        if (!entry) {
          const el = createCursorElement();
          const label = el.querySelector(".p2p-mouse-label") as HTMLElement;
          this.overlay.appendChild(el);
          entry = { el, label, data: payload, seenAt: Date.now() };
          this.cursors.set(payload.senderId, entry);
        } else {
          entry.data = payload;
          entry.seenAt = Date.now();
        }
        this.scheduleRender();
      };

      private sweepStale = () => {
        const cutoff = Date.now() - 5000;
        for (const [id, entry] of this.cursors.entries()) {
          if (entry.seenAt < cutoff) {
            entry.el.remove();
            this.cursors.delete(id);
          }
        }
      };

      private scheduleRender = () => {
        if (this.rafId !== null || this.cursors.size === 0) return;
        this.rafId = window.requestAnimationFrame(() => {
          this.rafId = null;
          this.renderCursors();
        });
      };

      private renderCursors() {
        const overlayRect = this.overlay.getBoundingClientRect();
        const contentRect = this.view.contentDOM.getBoundingClientRect();

        for (const entry of this.cursors.values()) {
          const m = entry.data.mouse;
          if (!m) continue;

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

          if (x === null || y === null) continue;

          const color = entry.data.color || "#30bced";
          entry.el.style.color = color;
          entry.label.textContent = entry.data.name || "Peer";
          entry.label.style.backgroundColor = color;
          entry.el.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
        }
      }

      update(update: ViewUpdate) {
        if (update.docChanged || update.geometryChanged) {
          this.scheduleRender();
        }
      }

      destroy() {
        this.unsubscribe();
        clearInterval(this.sweepTimer);
        if (this.rafId !== null) cancelAnimationFrame(this.rafId);
        this.view.dom.removeEventListener("mousemove", this.onMouseMove);
        this.view.dom.removeEventListener("mouseleave", this.onMouseLeave);
        this.view.scrollDOM.removeEventListener("scroll", this.scheduleRender);
        this.overlay.remove();
      }
    }
  );
}
