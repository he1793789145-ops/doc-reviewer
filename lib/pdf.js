'use strict';
/**
 * 零依赖 PDF 文本提取器
 * 支持：FlateDecode、ToUnicode CMap（含 bfchar/bfrange）、ObjStm、多层页面树
 * 不支持：加密 PDF、扫描件 OCR、CID 无 ToUnicode 的字体
 */

const zlib = require('node:zlib');

/* ---------------- 基础工具 ---------------- */

function latin1(buf) {
  return buf.toString('latin1');
}

/** 在 buffer 中找所有匹配，返回 [{start, end, groups}] */
function findAll(buf, re) {
  const out = [];
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(buf)) !== null) {
    out.push(m);
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  return out;
}

/* ---------------- 对象解析 ---------------- */

/**
 * 解析整个文件为对象表：{ objNum: {dict, streamRaw} }
 * 采用流式扫描，能处理 xref 损坏或 ObjStm 压缩的情况
 */
function parseObjects(buf) {
  const objs = new Map();
  const s = latin1(buf);
  // 注意：必须直接在字符串上做全局匹配，才能保证 index 与 buf 的字节偏移一致
  // （若用 Buffer 正则 + 另外的字符串索引，多字节字符会导致偏移错位）
  const re = /(\d+)\s+(\d+)\s+obj\b/g;
  const marks = [];
  let m;
  while ((m = re.exec(s)) !== null) {
    marks.push({ num: parseInt(m[1], 10), index: m.index, len: m[0].length });
    if (m.index === re.lastIndex) re.lastIndex++;
  }

  for (let i = 0; i < marks.length; i++) {
    const cur = marks[i];
    const bodyStart = cur.index + cur.len;
    const bodyEnd = i + 1 < marks.length ? marks[i + 1].index : s.length;
    const chunk = s.slice(bodyStart, bodyEnd);

    // stream 关键字：必须在字典区（前 4000 字符内），且后跟 EOL
    const head = chunk.slice(0, 4000);
    const sm = /stream(\r\n|\n|\r)/.exec(head);
    let dictRaw, streamRaw = null;

    if (sm) {
      dictRaw = chunk.slice(0, sm.index);
      const dataStart = sm.index + sm[0].length;
      let endAt = chunk.lastIndexOf('endstream');
      if (endAt < dataStart) endAt = chunk.length;
      let raw = chunk.slice(dataStart, endAt);
      // 去掉 endstream 前的换行
      raw = raw.replace(/(\r\n|\n|\r)$/, '');
      streamRaw = Buffer.from(raw, 'latin1');
    } else {
      dictRaw = chunk;
    }

    objs.set(cur.num, { dict: dictRaw, stream: streamRaw });
  }

  return objs;
}

/** 解码流（目前只处理 FlateDecode） */
function decodeStream(obj) {
  if (!obj || !obj.stream) return null;
  const d = obj.dict;
  if (/\/Filter\s*\/FlateDecode/.test(d)) {
    try {
      return zlib.inflateSync(obj.stream);
    } catch {
      try {
        return zlib.inflateRawSync(obj.stream);
      } catch {
        return null;
      }
    }
  }
  if (/\/Filter/.test(d)) {
    // 其他滤镜（DCT/JBIG2 等）是图像，跳过
    return null;
  }
  return obj.stream;
}

/* ---------------- ToUnicode CMap ---------------- */

/**
 * 解析 ToUnicode CMap，返回 Map<codeNumber, string>
 * 支持 beginbfchar/endbfchar 与 beginbfrange/endbfrange
 */
function parseToUnicode(text) {
  const map = new Map();
  if (!text) return map;

  // bfchar: <src> <dst>
  const bfcharBlocks = findAll(text, /beginbfchar([\s\S]*?)endbfchar/g);
  for (const blk of bfcharBlocks) {
    const body = blk[1];
    const pairs = findAll(body, /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g);
    for (const p of pairs) {
      const src = parseInt(p[1], 16);
      map.set(src, hexToUnicode(p[2]));
    }
  }

  // bfrange: <start> <end> <dst>  或  <start> <end> [<d1> <d2> ...]
  const bfrangeBlocks = findAll(text, /beginbfrange([\s\S]*?)endbfrange/g);
  for (const blk of bfrangeBlocks) {
    const body = blk[1];

    // 数组形式
    const arrRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([\s\S]*?)\]/g;
    let am;
    const consumed = [];
    while ((am = arrRe.exec(body)) !== null) {
      consumed.push([am.index, am.index + am[0].length]);
      const start = parseInt(am[1], 16);
      const items = findAll(am[3], /<([0-9A-Fa-f]+)>/g);
      items.forEach((it, i) => map.set(start + i, hexToUnicode(it[1])));
    }

    // 连续形式（跳过已被数组形式消费的区间）
    const seqRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
    let sm;
    while ((sm = seqRe.exec(body)) !== null) {
      if (consumed.some(([a, b]) => sm.index >= a && sm.index < b)) continue;
      const start = parseInt(sm[1], 16);
      const end = parseInt(sm[2], 16);
      const dstHex = sm[3];
      const dstStart = parseInt(dstHex, 16);
      const width = dstHex.length / 4 || 1;
      const count = end - start + 1;
      if (count > 65536) continue;
      for (let i = 0; i < count; i++) {
        const cp = dstStart + i;
        let s = '';
        for (let k = width - 1; k >= 0; k--) {
          s += String.fromCharCode((cp >> (k * 16)) & 0xffff);
        }
        map.set(start + i, s);
      }
    }
  }

  return map;
}

function hexToUnicode(hex) {
  let s = '';
  for (let i = 0; i + 4 <= hex.length; i += 4) {
    s += String.fromCharCode(parseInt(hex.substr(i, 4), 16));
  }
  if (hex.length % 4 === 2) {
    s += String.fromCharCode(parseInt(hex.substr(hex.length - 2), 16));
  }
  return s;
}

/* ---------------- 内容流文本提取 ---------------- */

/**
 * 从内容流中提取文本，并跟踪当前字体（/F5 12 Tf）
 * 返回 [{ parts: [...], font: 'F5' }]
 */
function extractTextOpsWithFont(content) {
  const out = [];
  let currentFont = null;

  // 逐个匹配 Tf（字体切换）与 Tj/TJ（文本）
  const tokenRe = /\/([A-Za-z0-9]+)\s+[\d.]+\s+Tf|(\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>)\s*(Tj|'|")|\[((?:[^\][])*)\]\s*TJ/g;
  let m;
  while ((m = tokenRe.exec(content)) !== null) {
    if (m[1]) {
      currentFont = m[1];
      continue;
    }

    if (m[4] !== undefined) {
      // TJ 数组
      const parts = findAll(m[4], /\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>/g).map((p) => {
        const tk = p[0];
        if (tk.startsWith('(')) return unescapePdfString(tk.slice(1, -1));
        return { hex: tk.slice(1, -1).replace(/\s+/g, '') };
      });
      out.push({ parts, font: currentFont });
    } else if (m[2]) {
      const tk = m[2];
      const part = tk.startsWith('(') ? unescapePdfString(tk.slice(1, -1)) : { hex: tk.slice(1, -1).replace(/\s+/g, '') };
      out.push({ parts: [part], font: currentFont });
    }
  }
  return out;
}

function unescapePdfString(s) {
  return s
    .replace(/\\([nrtbf()\\])/g, (_, c) => ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' }[c]))
    .replace(/\\([0-7]{1,3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)))
    .replace(/\\\r?\n/g, '');
}

/** 把 hex 串按 CMap 解码成文本 */
function decodeHexWithCMap(hex, cmap, bytesPerCode) {
  let out = '';
  const step = bytesPerCode || 2;
  for (let i = 0; i + step * 2 <= hex.length; i += step * 2) {
    const code = parseInt(hex.substr(i, step * 2), 16);
    const mapped = cmap.get(code);
    if (mapped !== undefined) out += mapped;
  }
  return out;
}

/* ---------------- 页面与资源关联 ---------------- */

/**
 * 从 startIdx 处的 '<<' 开始，返回配平的整个字典文本（处理嵌套 << >>）
 * 非贪婪正则会在内层第一个 >> 处截断，必须用括号计数
 */
function extractBalancedDict(text, startIdx) {
  if (text.slice(startIdx, startIdx + 2) !== '<<') return null;
  let depth = 0;
  for (let i = startIdx; i < text.length - 1; i++) {
    if (text[i] === '<' && text[i + 1] === '<') { depth++; i++; continue; }
    if (text[i] === '>' && text[i + 1] === '>') {
      depth--; i++;
      if (depth === 0) return text.slice(startIdx, i + 1);
    }
  }
  return null;
}

/** 取页面的 Resources 字典文本（支持直接写和间接引用） */
function getResourcesDict(pageObj, objs) {
  const dict = pageObj.dict;

  const direct = dict.search(/\/Resources\s*<</);
  if (direct >= 0) {
    const at = dict.indexOf('<<', direct);
    const blk = extractBalancedDict(dict, at);
    if (blk) return blk;
  }

  const ref = dict.match(/\/Resources\s+(\d+)\s+0\s+R/);
  if (ref) {
    const o = objs.get(parseInt(ref[1], 10));
    if (o) {
      const at = o.dict.indexOf('<<');
      if (at >= 0) return extractBalancedDict(o.dict, at);
    }
  }
  return null;
}

/**
 * 建立 字体资源名 -> ToUnicode 映射（按页面 Resources 解析）
 */
function buildPageFontMap(pageObj, objs) {
  const fontMap = new Map();
  const res = getResourcesDict(pageObj, objs);
  if (!res) return fontMap;

  const fAt = res.search(/\/Font\s*<</);
  let fontBlock = null;
  if (fAt >= 0) {
    fontBlock = extractBalancedDict(res, res.indexOf('<<', fAt));
  } else {
    // /Font N 0 R
    const fRef = res.match(/\/Font\s+(\d+)\s+0\s+R/);
    if (fRef) {
      const o = objs.get(parseInt(fRef[1], 10));
      if (o) fontBlock = o.dict;
    }
  }
  if (!fontBlock) return fontMap;

  const refs = findAll(fontBlock, /\/([A-Za-z0-9]+)\s+(\d+)\s+0\s+R/g);
  for (const r of refs) {
    const resName = r[1];
    const fontObj = objs.get(parseInt(r[2], 10));
    if (!fontObj) continue;

    const tuRef = fontObj.dict.match(/\/ToUnicode\s+(\d+)\s+0\s+R/);
    if (!tuRef) continue;

    const tuObj = objs.get(parseInt(tuRef[1], 10));
    if (!tuObj) continue;

    const dec = decodeStream(tuObj);
    if (!dec) continue;

    fontMap.set(resName, parseToUnicode(latin1(dec)));
  }

  return fontMap;
}

/** 全文档 ToUnicode 并集，作为兜底 */
function buildGlobalCMap(objs) {
  const maps = [];
  const seen = new Set();
  for (const [num, obj] of objs) {
    const ref = obj.dict.match(/\/ToUnicode\s+(\d+)\s+0\s+R/);
    if (!ref) continue;
    const tgt = ref[1];
    if (seen.has(tgt)) continue;
    seen.add(tgt);
    const tuObj = objs.get(parseInt(tgt, 10));
    if (!tuObj) continue;
    const dec = decodeStream(tuObj);
    if (dec) maps.push(parseToUnicode(latin1(dec)));
  }
  return maps;
}

/** 取页面内容流（支持 Contents 为数组） */
function getPageContents(pageObj, objs) {
  const dict = pageObj.dict;
  const buffers = [];

  const single = dict.match(/\/Contents\s+(\d+)\s+0\s+R/);
  if (single) {
    const o = objs.get(parseInt(single[1], 10));
    const d = decodeStream(o);
    if (d) buffers.push(d);
  } else {
    const arr = dict.match(/\/Contents\s*\[([^\]]*)\]/);
    if (arr) {
      for (const ref of findAll(arr[1], /(\d+)\s+0\s+R/g)) {
        const o = objs.get(parseInt(ref[1], 10));
        const d = decodeStream(o);
        if (d) buffers.push(d);
      }
    }
  }
  return buffers;
}

/* ---------------- 主入口 ---------------- */

/**
 * 提取 PDF 文本
 * @returns {{pages: string[], text: string, meta: object}}
 */
function extractPdf(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);

  if (!buf.subarray(0, 5).toString('latin1').startsWith('%PDF')) {
    throw new Error('不是有效的 PDF 文件（缺少 %PDF 头）');
  }
  if (/\/Encrypt\s+\d+\s+0\s+R/.test(latin1(buf.subarray(0, Math.min(buf.length, 200000))))) {
    throw new Error('PDF 已加密，本工具不支持加密文档');
  }

  const objs = parseObjects(buf);
  const globalCMaps = buildGlobalCMap(objs);

  // 按对象号顺序取所有 /Type /Page
  const pageNums = [];
  for (const [num, obj] of objs) {
    if (/\/Type\s*\/Page(?![s])/.test(obj.dict)) pageNums.push(num);
  }
  pageNums.sort((a, b) => a - b);

  const pages = [];
  let totalFonts = 0;

  for (const pnum of pageNums) {
    const pageObj = objs.get(pnum);
    const fontMap = buildPageFontMap(pageObj, objs);
    totalFonts += fontMap.size;

    const contents = getPageContents(pageObj, objs);
    let pageText = '';

    for (const cbuf of contents) {
      const content = latin1(cbuf);
      const ops = extractTextOpsWithFont(content);

      for (const op of ops) {
        for (const part of op.parts) {
          if (typeof part === 'string') {
            pageText += part;
          } else if (part && part.hex) {
            let decoded = null;

            // 1) 当前字体自己的 CMap 最准
            const cm = op.font ? fontMap.get(op.font) : null;
            if (cm) {
              const t = decodeHexWithCMap(part.hex, cm);
              if (t) decoded = t;
            }

            // 2) 回退：全局 CMap 里找能解出最多字的那个
            if (!decoded) {
              let best = '';
              for (const m of globalCMaps) {
                const t = decodeHexWithCMap(part.hex, m);
                if (t.length > best.length) best = t;
              }
              if (best) decoded = best;
            }

            if (decoded) pageText += decoded;
          }
        }
        pageText += ' ';
      }
    }

    pages.push(pageText.replace(/[ \t]+/g, ' ').trim());
  }

  const text = pages.join('\n\n');
  return {
    pages,
    text,
    meta: {
      pageCount: pages.length,
      objectCount: objs.size,
      cmapCount: totalFonts,
      bytes: buf.length,
    },
  };
}

module.exports = { extractPdf };
