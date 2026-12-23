import { App, Modal, Notice, Setting } from "obsidian";
import type { KeyBackupFile } from "./types";

export class KeyDisplayModal extends Modal {
  constructor(app: App, private titleText: string, private keyText: string) {
    super(app);
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: this.titleText });
    contentEl.createEl("p", {
      text: "Select and copy the full text below:",
      cls: "p2p-muted",
    });
    const box = contentEl.createEl("textarea", { cls: "p2p-invite-box" });
    box.value = this.keyText;
    box.rows = 8;
    box.readOnly = true;
    box.onclick = () => box.select();
  }
}

export class ImportKeysModal extends Modal {
  private jsonInput = "";

  constructor(
    app: App,
    private onImport: (backup: KeyBackupFile) => Promise<void>
  ) {
    super(app);
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "Import Identity Keys" });
    contentEl.createEl("p", {
      text: "Restore a previously downloaded p2p-collab-keys-*.json backup.",
      cls: "p2p-muted",
    });

    const fileRow = contentEl.createDiv({ cls: "p2p-actions-row" });
    const fileInput = fileRow.createEl("input", { type: "file" });
    fileInput.accept = ".json,application/json";
    fileInput.onchange = async () => {
      const f = fileInput.files?.[0];
      if (!f) return;
      this.jsonInput = await f.text();
      box.value = this.jsonInput;
    };

    const box = contentEl.createEl("textarea", { cls: "p2p-invite-box" });
    box.placeholder = "Or paste backup JSON here...";
    box.rows = 7;
    box.oninput = () => (this.jsonInput = box.value);

    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText("Restore Keys")
        .setCta()
        .onClick(async () => {
          try {
            const parsed = JSON.parse(this.jsonInput.trim()) as KeyBackupFile;
            if (
              !parsed.identity?.pubKeyId ||
              !parsed.identity?.signingPrivateJwk ||
              !parsed.identity?.ecdhPrivateJwk
            ) {
              throw new Error("Invalid key backup file");
            }
            this.close();
            await this.onImport(parsed);
          } catch {
            new Notice("Invalid key backup JSON.");
          }
        })
    );
  }
}
