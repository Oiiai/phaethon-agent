'use strict';

class ToolError extends Error {
  constructor(message, meta) {
    super(message);
    this.name = 'ToolError';
    this.meta = meta || {};
  }
}

class PermissionDenied extends Error {
  constructor(message) {
    super(message || '用户拒绝了该操作');
    this.name = 'PermissionDenied';
  }
}

class AbortError extends Error {
  constructor(message) {
    super(message || '任务已取消');
    this.name = 'AbortError';
  }
}

class ProviderError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = info.status;
    this.capability = !!info.capability;
  }
}

module.exports = { ToolError, PermissionDenied, AbortError, ProviderError };
