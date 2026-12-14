'use strict';
const { OllamaProvider } = require('./ollama');
const { LlamaCppProvider } = require('./llamacpp');

class ProviderHub {
  constructor(config) {
    this.config = config;
    this.instances = new Map();
  }

  get(id) {
    const key = id || this.config.all().providers.active;
    const cfg = this.config.all().providers[key];
    if (!cfg) throw new Error(`未知的模型服务：${key}`);
    const cached = this.instances.get(key);
    if (cached && cached.cfg === cfg) return cached.instance;
    const instance = key === 'ollama' ? new OllamaProvider(cfg) : new LlamaCppProvider(cfg);
    this.instances.set(key, { cfg, instance });
    return instance;
  }

  active() {
    return this.get(this.config.all().providers.active);
  }

  async probe(id, urlOverride) {
    let provider = this.get(id);
    if (urlOverride) {
      const cfg = { ...this.config.all().providers[provider.id], url: urlOverride };
      const Ctor = provider.constructor;
      provider = new Ctor(cfg);
    }
    const started = Date.now();
    let health;
    let models = [];
    try {
      health = await provider.health();
      if (!health.ok) {
        return { ok: false, provider: provider.id, url: provider.baseUrl, error: health.error, latency: health.latency, models: [] };
      }
      try {
        models = await provider.listModels();
      } catch (e) {
        return { ok: false, provider: provider.id, url: provider.baseUrl, error: e.message, latency: Date.now() - started, models: [] };
      }
      return { ok: true, provider: provider.id, url: provider.baseUrl, latency: health.latency ?? Date.now() - started, models };
    } catch (e) {
      return { ok: false, provider: provider.id, url: provider.baseUrl, error: e.message, latency: Date.now() - started, models: [] };
    }
  }
}

module.exports = { ProviderHub, OllamaProvider, LlamaCppProvider };
