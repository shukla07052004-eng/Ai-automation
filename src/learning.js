import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { dirname } from "path";

export function normalizeUrlPattern(url) {
  try {
    const u = new URL(url);
    let path = u.pathname.replace(/\/+$/, "");
    // Remove trailing numbers and common dynamic segments
    path = path.replace(/\/\d+$/g, "").replace(/\/lesson-\d+$/i, "/lesson-N");
    return `${u.hostname}${path}`;
  } catch {
    return url;
  }
}

export class LearningStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = this._load();
  }

  labelsForUrl(url) {
    const key = normalizeUrlPattern(url);
    const entry = this.data[key];
    if (!entry || !Array.isArray(entry.successLabels)) return [];
    // Return labels sorted by success count descending
    return [...entry.successLabels].sort((a, b) => (entry.counts[b] || 0) - (entry.counts[a] || 0));
  }

  recordSuccess(url, label) {
    const key = normalizeUrlPattern(url);
    if (!this.data[key]) {
      this.data[key] = { successLabels: [], counts: {} };
    }
    const entry = this.data[key];
    if (!entry.successLabels.includes(label)) {
      entry.successLabels.push(label);
    }
    entry.counts[label] = (entry.counts[label] || 0) + 1;
    this._save();
  }

  _load() {
    if (!existsSync(this.filePath)) return {};
    try {
      return JSON.parse(readFileSync(this.filePath, "utf-8"));
    } catch {
      return {};
    }
  }

  _save() {
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), "utf-8");
  }
}
