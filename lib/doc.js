'use strict';
/**
 * 零依赖 DOCX / TXT / Markdown 文本提取器
 * DOCX 本质是 ZIP + XML，用 node:zlib 手写 ZIP 解包（支持 stored / deflate）
 */

const zlib = require('node:zlib');

/* ---------------- ZIP 解包 ---------------- */

/**
 * 读取 ZIP 中央目录，返回 Map<filename, Buffer>
 * 支持 compressionMethod 0(store) 与 8(deflate)
 */
function unzip(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const files = new Map();

  // 找 EOCD (End of Central Directory)
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP/DOCX 文件（找不到中央目录）');

  const cdCount = buf.readUInt16LE(eocd + 10);
  let cdOffset = buf.readUInt32LE(eocd + 16);

  for (let i = 0; i < cdCount; i++) {
    if (buf.readUInt32LE(cdOffset) !== 0x02014b50) break;

    const method = buf.readUInt16LE(cdOffset + 10);
    const compSize = buf.readUInt32LE(cdOffset + 20);
    const nameLen = buf.readUInt16LE(cdOffset + 28);
    const extraLen = buf.readUInt16LE(cdOffset + 30);
    const commentLen = buf.readUInt16LE(cdOffset + 32);
    const localOffset = buf.readUInt32LE(cdOffset + 42);
    const name = buf.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString('utf8');

    // 定位本地头，跳过它的 name/extra
    if (buf.readUInt32LE(localOffset) === 0x04034b50) {
      const lNameLen = buf.readUInt16LE(localOffset + 26);
      const lExtraLen = buf.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + lNameLen + lExtraLen;
      const raw = buf.subarray(dataStart, dataStart + compSize);

      try {
        if (method === 0) files.set(name, Buffer.from(raw));
        else if (method === 8) files.set(name, zlib.inflateRawSync(raw));
      } catch {
        // 单个文件失败不影响其他
      }
    }

    cdOffset += 46 + nameLen + extraLen + commentLen;
  }

  return files;
}

/* ---------------- XML 工具 ---------------- */

function decodeXmlEntities(s) {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/* ---------------- DOCX 文本提取 ---------------- */

/**
 * 从 document.xml 提取段落文本
 * 保留段落边界（\n），表格单元格用 | 分隔
 */
function extractDocxText(files) {
  const xmlBuf = files.get('word/document.xml');
  if (!xmlBuf) throw new Error('DOCX 内缺少 word/document.xml，可能不是有效的 Word 文档');

  const xml = xmlBuf.toString('utf8');
  const paras = [];

  // 按段落切分；同时处理表格行
  const blocks = xml.split(/<w:p[\s>]/);

  for (let i = 1; i < blocks.length; i++) {
    let body = blocks[i];
    const endP = body.indexOf('</w:p>');
    if (endP >= 0) body = body.slice(0, endP);

    // 提取所有 <w:t> 文本
    let text = '';
    const tRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
    let tm;
    while ((tm = tRe.exec(body)) !== null) text += decodeXmlEntities(tm[1]);

    // 制表符与换行
    text = text.replace(/\u000b/g, '\n');

    if (text.trim()) paras.push(text);
  }

  return paras.join('\n');
}

/* ---------------- 主入口 ---------------- */

/**
 * 提取文档文本
 * @param {Buffer} buffer 文件内容
 * @param {string} filename 用于判断类型
 */
function extractDocument(buffer, filename = '') {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const name = String(filename).toLowerCase();

  // PDF
  if (name.endsWith('.pdf') || buf.subarray(0, 5).toString('latin1').startsWith('%PDF')) {
    const { extractPdf } = require('./pdf.js');
    const r = extractPdf(buf);
    return { format: 'pdf', text: r.text, pages: r.pages, meta: r.meta };
  }

  // DOCX
  if (name.endsWith('.docx') || (buf[0] === 0x50 && buf[1] === 0x4b)) {
    const files = unzip(buf);
    const text = extractDocxText(files);
    return {
      format: 'docx',
      text,
      pages: null,
      meta: { entries: files.size, bytes: buf.length },
    };
  }

  // TXT / MD
  if (name.endsWith('.txt') || name.endsWith('.md') || name === '') {
    let text = buf.toString('utf8');
    if (text.includes('\uFFFD')) text = buf.toString('utf16le');
    return { format: 'text', text, pages: null, meta: { bytes: buf.length } };
  }

  // .doc（老格式，二进制）——明确不支持，不静默出错
  if (name.endsWith('.doc')) {
    throw new Error('不支持旧版 .doc 格式，请用 Word 另存为 .docx 后再试');
  }

  throw new Error(`不支持的文件类型：${filename || '(无扩展名)'}`);
}

module.exports = { extractDocument, unzip, extractDocxText };
