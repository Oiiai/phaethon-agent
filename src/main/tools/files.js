'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { ToolError } = require('../errors');

const SKIP_DIRS = new Set(['.git', 'node_modules']);

function formatSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i++;
        if (glob[i + 1] === '/') i++;
      } else re += '[^/]*';
    } else if (ch === '?') re += '[^/]';
    else if ('\\^$.|+()[]{}'.includes(ch)) re += '\\' + ch;
    else re += ch;
  }
  return new RegExp(`^${re}$`, 'i');
}

function walkFiles(root, opts = {}) {
  const out = [];
  const maxFiles = opts.maxFiles || 5000;
  const stack = [root];
  while (stack.length && out.length < maxFiles) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name) && !opts.onlyFiles) stack.push(full);
        if (opts.onlyFiles) out.push(full);
        else if (opts.onDir) opts.onDir(full);
      } else if (ent.isFile()) {
        out.push(full);
      }
    }
  }
  return out;
}

function isBinary(buf) {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i++) if (buf[i] === 0) return true;
  return false;
}

function readText(file) {
  const buf = fs.readFileSync(file);
  if (isBinary(buf)) throw new ToolError(`${file} 看起来是二进制文件，无法作为文本读取`);
  return buf.toString('utf8');
}

function filesTools(pm) {
  const ensure = (p, mode, ctx) => pm.ensurePath(p, mode, ctx);

  const read_file = {
    group: 'file',
    name: 'read_file',
    description: 'Read lines from a text file. Use offset/limit for large files.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path, relative to workspace or absolute' },
        offset: { type: 'integer', description: 'First line number to read (1-based, default 1)' },
        limit: { type: 'integer', description: 'Max lines to return (default 400, max 2000)' },
      },
      required: ['path'],
    },
    async handler(args, ctx) {
      const abs = await ensure(args.path, 'read', ctx);
      let stat;
      try {
        stat = fs.statSync(abs);
      } catch {
        throw new ToolError(`文件不存在：${args.path}`);
      }
      if (stat.isDirectory()) throw new ToolError(`这是一个目录：${args.path}（请用 list_dir）`);
      const text = readText(abs);
      const lines = text.split(/\r?\n/);
      const offset = Math.max(1, args.offset || 1);
      const limit = Math.min(2000, Math.max(1, args.limit || 400));
      const slice = lines.slice(offset - 1, offset - 1 + limit);
      const numbered = slice.map((line, i) => `${offset + i}\t${line}`).join('\n');
      const end = Math.min(lines.length, offset - 1 + slice.length);
      const notice = `\n[${args.path}: lines ${offset}-${end} of ${lines.length}]`;
      return { output: numbered + notice, meta: { path: abs, lines: lines.length } };
    },
  };

  const create_file = {
    group: 'file',
    name: 'create_file',
    description: 'Create a file (and parent directories). Fails if it exists unless overwrite=true.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
        overwrite: { type: 'boolean', description: 'Replace existing file (requires approval)' },
      },
      required: ['path', 'content'],
    },
    async handler(args, ctx) {
      const abs = await ensure(args.path, 'write', ctx);
      if (fs.existsSync(abs)) {
        if (!args.overwrite) throw new ToolError(`文件已存在：${args.path}。如需覆盖请传 overwrite=true 或使用 edit_file`);
        await pm.confirm({
          kind: 'path',
          title: '确认覆盖文件',
          detail: abs,
          tool: ctx.toolName,
          sessionable: false,
          deniedMessage: '用户拒绝了覆盖操作',
        }, ctx);
      }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, args.content, 'utf8');
      return { output: `已创建 ${args.path}（${Buffer.byteLength(args.content)} 字节）`, meta: { path: abs } };
    },
  };

  const edit_file = {
    group: 'file',
    name: 'edit_file',
    description: 'Replace exact text in a file. old_text must match exactly once unless replace_all=true.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        old_text: { type: 'string' },
        new_text: { type: 'string' },
        replace_all: { type: 'boolean' },
      },
      required: ['path', 'old_text', 'new_text'],
    },
    async handler(args, ctx) {
      if (args.old_text === '') throw new ToolError('old_text 不能为空');
      if (args.old_text === args.new_text) throw new ToolError('old_text 与 new_text 相同，无需修改');
      const abs = await ensure(args.path, 'write', ctx);
      if (!fs.existsSync(abs)) throw new ToolError(`文件不存在：${args.path}`);
      const text = readText(abs);
      const count = text.split(args.old_text).length - 1;
      if (count === 0) throw new ToolError('未找到 old_text，请先读取文件确认原文');
      if (count > 1 && !args.replace_all) {
        throw new ToolError(`old_text 匹配到 ${count} 处，请提供更长的上下文或设置 replace_all=true`);
      }
      const next = args.replace_all
        ? text.split(args.old_text).join(args.new_text)
        : text.replace(args.old_text, () => args.new_text);
      fs.writeFileSync(abs, next, 'utf8');
      return { output: `已更新 ${args.path}（替换 ${args.replace_all ? count : 1} 处）`, meta: { path: abs, replaced: args.replace_all ? count : 1 } };
    },
  };

  const delete_file = {
    group: 'file',
    name: 'delete_file',
    description: 'Delete a file. Always asks the user for confirmation.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    async handler(args, ctx) {
      const abs = await ensure(args.path, 'delete', ctx);
      let stat;
      try {
        stat = fs.lstatSync(abs);
      } catch {
        throw new ToolError(`文件不存在：${args.path}`);
      }
      if (stat.isDirectory()) throw new ToolError('不能删除目录，delete_file 仅用于文件');
      fs.unlinkSync(abs);
      return { output: `已删除 ${args.path}` };
    },
  };

  const move_file = {
    group: 'file',
    name: 'move_file',
    description: 'Rename or move a file or directory.',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string' },
        to: { type: 'string' },
      },
      required: ['from', 'to'],
    },
    async handler(args, ctx) {
      const from = await ensure(args.from, 'write', ctx);
      const to = await ensure(args.to, 'write', ctx);
      if (!fs.existsSync(from)) throw new ToolError(`源路径不存在：${args.from}`);
      if (fs.existsSync(to)) {
        await pm.confirm({
          kind: 'path',
          title: '确认覆盖目标路径',
          detail: to,
          tool: ctx.toolName,
          sessionable: false,
          deniedMessage: '用户拒绝了覆盖操作',
        }, ctx);
      }
      fs.mkdirSync(path.dirname(to), { recursive: true });
      try {
        fs.renameSync(from, to);
      } catch (e) {
        if (e.code === 'EXDEV') {
          fs.cpSync(from, to, { recursive: true });
          fs.rmSync(from, { recursive: true, force: true });
        } else throw e;
      }
      return { output: `已移动 ${args.from} → ${args.to}` };
    },
  };

  const make_dir = {
    group: 'file',
    name: 'make_dir',
    description: 'Create a directory including parents.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    async handler(args, ctx) {
      const abs = await ensure(args.path, 'write', ctx);
      fs.mkdirSync(abs, { recursive: true });
      return { output: `已创建目录 ${args.path}` };
    },
  };

  const list_dir = {
    group: 'file',
    name: 'list_dir',
    description: 'List a directory tree up to a given depth.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path (default ".")' },
        depth: { type: 'integer', description: 'Max depth 1-4 (default 2)' },
      },
    },
    async handler(args, ctx) {
      const abs = await ensure(args.path || '.', 'read', ctx);
      let stat;
      try {
        stat = fs.statSync(abs);
      } catch {
        throw new ToolError(`目录不存在：${args.path || '.'}`);
      }
      if (!stat.isDirectory()) throw new ToolError(`不是目录：${args.path}`);
      const depth = Math.min(4, Math.max(1, args.depth || 2));
      const lines = [];
      let count = 0;
      const MAX = 400;
      const walk = (dir, prefix, level) => {
        if (count >= MAX) return;
        let entries;
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
        for (const ent of entries) {
          if (count >= MAX) {
            lines.push(`${prefix}… 输出已截断`);
            return;
          }
          const full = path.join(dir, ent.name);
          const rel = path.relative(abs, full).split(path.sep).join('/');
          if (ent.isDirectory()) {
            lines.push(`${prefix}${ent.name}/`);
            count++;
            if (level < depth && !SKIP_DIRS.has(ent.name)) walk(full, prefix + '  ', level + 1);
          } else if (ent.isFile()) {
            let size = 0;
            try {
              size = fs.statSync(full).size;
            } catch {
              /* ignore */
            }
            lines.push(`${prefix}${ent.name}  (${formatSize(size)})`);
            count++;
          }
        }
      };
      walk(abs, '', 1);
      return { output: `${args.path || '.'}:\n${lines.join('\n') || '(空目录)'}`, meta: { count } };
    },
  };

  const search_files = {
    group: 'file',
    name: 'search_files',
    description: 'Find files whose path matches a glob pattern (e.g. "*.js", "src/**/*.css").',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern matched against file name or relative path' },
        path: { type: 'string', description: 'Root directory (default ".")' },
        max_results: { type: 'integer' },
      },
      required: ['pattern'],
    },
    async handler(args, ctx) {
      const abs = await ensure(args.path || '.', 'read', ctx);
      const files = walkFiles(abs, { maxFiles: 8000 });
      const re = globToRegExp(args.pattern);
      const baseRe = args.pattern.includes('/') ? null : globToRegExp(args.pattern);
      const max = Math.min(500, Math.max(1, args.max_results || 100));
      const hits = [];
      for (const f of files) {
        const rel = path.relative(abs, f).split(path.sep).join('/');
        if (re.test(rel) || (baseRe && baseRe.test(path.basename(f)))) {
          hits.push(rel);
          if (hits.length >= max) break;
        }
      }
      return { output: hits.length ? hits.join('\n') : '未找到匹配文件', meta: { count: hits.length } };
    },
  };

  const grep_files = {
    group: 'file',
    name: 'grep_files',
    description: 'Search text content across files with a regular expression.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression' },
        path: { type: 'string', description: 'Root directory (default ".")' },
        glob: { type: 'string', description: 'Optional file filter glob, e.g. "*.js"' },
        case_sensitive: { type: 'boolean', description: 'Default false' },
        max_results: { type: 'integer' },
      },
      required: ['pattern'],
    },
    async handler(args, ctx) {
      const abs = await ensure(args.path || '.', 'read', ctx);
      let re;
      try {
        re = new RegExp(args.pattern, args.case_sensitive ? '' : 'i');
      } catch (e) {
        throw new ToolError(`正则表达式无效：${e.message}`);
      }
      const filter = args.glob ? globToRegExp(args.glob) : null;
      const max = Math.min(200, Math.max(1, args.max_results || 50));
      const hits = [];
      let scanned = 0;
      for (const file of walkFiles(abs, { maxFiles: 5000 })) {
        const rel = path.relative(abs, file).split(path.sep).join('/');
        if (filter && !filter.test(path.basename(file)) && !filter.test(rel)) continue;
        let stat;
        try {
          stat = fs.statSync(file);
        } catch {
          continue;
        }
        if (stat.size > 2 * 1024 * 1024) continue;
        let text;
        try {
          const buf = fs.readFileSync(file);
          if (isBinary(buf)) continue;
          text = buf.toString('utf8');
        } catch {
          continue;
        }
        scanned++;
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (re.test(lines[i])) {
            hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 220)}`);
            if (hits.length >= max) break;
          }
        }
        if (hits.length >= max) break;
      }
      return {
        output: hits.length ? hits.join('\n') : `未找到匹配内容（扫描 ${scanned} 个文件）`,
        meta: { matches: hits.length, scanned },
      };
    },
  };

  const replace_in_files = {
    group: 'file',
    name: 'replace_in_files',
    description: 'Find and replace text across many files. Preview with dry_run=true first.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Text or regex to find' },
        replacement: { type: 'string' },
        path: { type: 'string', description: 'Root directory (default ".")' },
        glob: { type: 'string', description: 'File filter glob e.g. "*.js"' },
        regex: { type: 'boolean', description: 'Treat pattern as regex (default false, literal)' },
        dry_run: { type: 'boolean', description: 'Only report matches, do not write' },
      },
      required: ['pattern', 'replacement'],
    },
    async handler(args, ctx) {
      if (!args.pattern) throw new ToolError('pattern 不能为空');
      const root = await ensure(args.path || '.', 'write', ctx);
      let re;
      try {
        re = new RegExp(args.regex ? args.pattern : args.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
      } catch (e) {
        throw new ToolError(`正则无效：${e.message}`);
      }
      const filter = args.glob ? globToRegExp(args.glob) : null;
      const planned = [];
      let total = 0;
      for (const file of walkFiles(root, { maxFiles: 5000 })) {
        const rel = path.relative(root, file).split(path.sep).join('/');
        if (filter && !filter.test(path.basename(file)) && !filter.test(rel)) continue;
        let stat;
        try {
          stat = fs.statSync(file);
        } catch {
          continue;
        }
        if (stat.size > 2 * 1024 * 1024) continue;
        let text;
        try {
          const buf = fs.readFileSync(file);
          if (isBinary(buf)) continue;
          text = buf.toString('utf8');
        } catch {
          continue;
        }
        re.lastIndex = 0;
        const matches = text.match(re);
        if (!matches) continue;
        const next = text.replace(re, () => args.replacement);
        planned.push({ file, rel, next, count: matches.length });
        total += matches.length;
        if (planned.length >= 200) break;
      }
      if (!planned.length) return { output: '没有文件匹配' };
      const summary = planned.map((p) => `${p.rel} (${p.count})`).join('\n');
      if (args.dry_run) {
        return { output: `预览：将在 ${planned.length} 个文件中替换 ${total} 处：\n${summary}`, meta: { files: planned.length, matches: total } };
      }
      await pm.confirm({
        kind: 'tool',
        title: '确认批量替换文件内容',
        detail: `将在 ${planned.length} 个文件中替换 ${total} 处：\n${summary}`,
        tool: ctx.toolName,
        sessionable: false,
        deniedMessage: '用户拒绝了批量替换',
      }, ctx);
      for (const p of planned) fs.writeFileSync(p.file, p.next, 'utf8');
      return { output: `已替换 ${planned.length} 个文件，共 ${total} 处：\n${summary}`, meta: { files: planned.length, matches: total } };
    },
  };

  const batch_files = {
    group: 'file',
    name: 'batch_files',
    description: 'Apply several file operations in one call. Each op has "op": create|write|delete|rename|mkdir.',
    parameters: {
      type: 'object',
      properties: {
        operations: {
          type: 'array',
          description: 'Operations to run in order',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['create', 'write', 'delete', 'rename', 'mkdir'] },
              path: { type: 'string' },
              content: { type: 'string' },
              from: { type: 'string' },
              to: { type: 'string' },
            },
            required: ['op'],
          },
        },
      },
      required: ['operations'],
    },
    async handler(args, ctx) {
      if (!args.operations.length) throw new ToolError('operations 不能为空');
      if (args.operations.length > 100) throw new ToolError('一次最多 100 个操作');
      const resolved = [];
      let needsConfirm = false;
      const reasons = [];
      for (const op of args.operations) {
        if (!['create', 'write', 'delete', 'rename', 'mkdir'].includes(op.op)) {
          throw new ToolError(`未知操作：${op.op}`);
        }
        if (op.op === 'rename') {
          if (!op.from || !op.to) throw new ToolError('rename 需要 from 和 to');
          const from = await ensure(op.from, 'write', { ...ctx, signal: ctx.signal });
          const to = await ensure(op.to, 'write', { ...ctx, signal: ctx.signal });
          resolved.push({ ...op, fromAbs: from, toAbs: to });
        } else {
          if (!op.path) throw new ToolError(`${op.op} 需要 path`);
          if ((op.op === 'create' || op.op === 'write') && typeof op.content !== 'string') {
            throw new ToolError(`${op.op} 需要 content`);
          }
          let abs;
          try {
            abs = await ensure(op.path, op.op === 'delete' ? 'delete' : 'write', { ...ctx, signal: ctx.signal }, { skipConfirm: true });
          } catch (e) {
            if (e.outside) {
              needsConfirm = true;
              reasons.push(`工作区外：${op.path}`);
              abs = pm.resolvePath(op.path);
            } else throw e;
          }
          if (op.op === 'delete') {
            needsConfirm = true;
            reasons.push(`删除：${op.path}`);
          }
          resolved.push({ ...op, abs });
        }
      }
      if (needsConfirm) {
        await pm.confirm({
          kind: 'tool',
          title: '确认批量文件操作',
          detail: reasons.join('\n'),
          tool: ctx.toolName,
          sessionable: false,
          deniedMessage: '用户拒绝了批量操作',
        }, ctx);
      }
      const log = [];
      for (const op of resolved) {
        if (op.op === 'create') {
          if (fs.existsSync(op.abs)) throw new ToolError(`文件已存在：${op.path}`);
          fs.mkdirSync(path.dirname(op.abs), { recursive: true });
          fs.writeFileSync(op.abs, op.content, 'utf8');
          log.push(`创建 ${op.path}`);
        } else if (op.op === 'write') {
          fs.mkdirSync(path.dirname(op.abs), { recursive: true });
          fs.writeFileSync(op.abs, op.content, 'utf8');
          log.push(`写入 ${op.path}`);
        } else if (op.op === 'mkdir') {
          fs.mkdirSync(op.abs, { recursive: true });
          log.push(`目录 ${op.path}`);
        } else if (op.op === 'delete') {
          if (!fs.existsSync(op.abs)) throw new ToolError(`文件不存在：${op.path}`);
          fs.unlinkSync(op.abs);
          log.push(`删除 ${op.path}`);
        } else if (op.op === 'rename') {
          if (!fs.existsSync(op.fromAbs)) throw new ToolError(`源路径不存在：${op.from}`);
          fs.mkdirSync(path.dirname(op.toAbs), { recursive: true });
          fs.renameSync(op.fromAbs, op.toAbs);
          log.push(`移动 ${op.from} → ${op.to}`);
        }
      }
      return { output: `完成 ${log.length} 个操作：\n${log.join('\n')}`, meta: { count: log.length } };
    },
  };

  return [
    read_file,
    create_file,
    edit_file,
    delete_file,
    move_file,
    make_dir,
    list_dir,
    search_files,
    grep_files,
    replace_in_files,
    batch_files,
  ];
}

module.exports = { filesTools };
