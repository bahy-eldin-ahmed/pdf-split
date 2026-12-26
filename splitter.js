/* تقسيم PDF لأجزاء — منطق التقسيم (بيشتغل في المتصفح وفي Node للاختبار) */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./pdf-lib.min.js'));
  } else {
    root.PDFSplitter = factory(root.PDFLib);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (PDFLib) {
  'use strict';

  var MB = 1024 * 1024;
  var DEFAULT_MAX_BYTES = Math.floor(9.5 * MB); // أقل من ١٠ ميجا بهامش أمان
  var SMALL_FILE_MAX = 10 * MB;                 // الملف الصغير: ٢ أو ٣ أجزاء
  var SMALL_FILE_THREE_PARTS_MIN_PAGES = 10;

  function range(start, count) {
    var out = [];
    for (var i = 0; i < count; i++) out.push(start + i);
    return out;
  }

  async function makePart(src, start, count) {
    var doc = await PDFLib.PDFDocument.create();
    var pages = await doc.copyPages(src, range(start, count));
    for (var i = 0; i < pages.length; i++) doc.addPage(pages[i]);
    return await doc.save({ useObjectStreams: true });
  }

  /**
   * bytes: Uint8Array للملف الأصلي
   * options: { maxBytes, onProgress }
   * يرجع: { totalPages, totalBytes, parts:[{number, from, to, pageCount, bytes, ok}], warnings }
   */
  async function splitPdf(bytes, options) {
    options = options || {};
    var maxBytes = options.maxBytes || DEFAULT_MAX_BYTES;
    var onProgress = options.onProgress || function () {};

    if (!PDFLib || !PDFLib.PDFDocument) throw new Error('NO_LIB');
    if (!bytes || !bytes.length) throw new Error('EMPTY');

    onProgress({ stage: 'read', done: 0, total: 0 });

    var src;
    try {
      src = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    } catch (e) {
      throw new Error('BAD_PDF');
    }

    var totalPages = src.getPageCount();
    if (!totalPages) throw new Error('NO_PAGES');

    var warnings = [];
    var parts = [];
    var i;

    function pushPart(start, count, partBytes) {
      parts.push({
        number: parts.length + 1,
        from: start + 1,
        to: start + count,
        pageCount: count,
        bytes: partBytes,
        ok: false
      });
    }

    if (totalPages === 1) {
      pushPart(0, 1, await makePart(src, 0, 1));
    } else if (bytes.length <= SMALL_FILE_MAX) {
      // ملف صغير: من غير سؤال — ٢ أو ٣ أجزاء متساوية تقريبًا
      var k = totalPages >= SMALL_FILE_THREE_PARTS_MIN_PAGES ? 3 : 2;
      if (k > totalPages) k = totalPages;
      var per = Math.ceil(totalPages / k);
      for (i = 0; i < totalPages; i += per) {
        var c = Math.min(per, totalPages - i);
        onProgress({ stage: 'split', done: parts.length + 1, total: k });
        pushPart(i, c, await makePart(src, i, c));
      }
    } else {
      // ملف كبير: كل جزء أقل من الحد
      var perPage = bytes.length / totalPages;
      var idx = 0;
      while (idx < totalPages) {
        var count = Math.max(1, Math.min(totalPages - idx, Math.floor((maxBytes * 0.9) / perPage)));
        onProgress({ stage: 'split', done: parts.length + 1, total: 0 });
        var partBytes = await makePart(src, idx, count);
        var guard = 0;
        while (partBytes.length > maxBytes && count > 1 && guard < 20) {
          var next = Math.floor(count * ((maxBytes * 0.92) / partBytes.length));
          if (next >= count) next = count - 1;
          if (next < 1) next = 1;
          count = next;
          partBytes = await makePart(src, idx, count);
          guard++;
        }
        if (partBytes.length > maxBytes && count === 1) {
          warnings.push('صفحة رقم ' + (idx + 1) + ' لوحدها أكبر من ١٠ ميجا، فمش ممكن تتقسم أكتر.');
        }
        // لو الجزء طلع أصغر من اللازم نكبّره شوية (محاولتين بس)
        var grow = 0;
        while (partBytes.length < maxBytes * 0.7 && idx + count < totalPages && grow < 2) {
          var want = Math.min(totalPages - idx, Math.floor(count * ((maxBytes * 0.92) / partBytes.length)));
          if (want <= count) break;
          var grown = await makePart(idx, want);
          if (grown.length > maxBytes) break;
          count = want;
          partBytes = grown;
          grow++;
        }
        pushPart(idx, count, partBytes);
        perPage = partBytes.length / count; // نضبط التقدير على الحجم الحقيقي
        idx += count;
      }
    }

    // التأكد إن كل جزء بيفتح وعدد صفحاته صح
    for (i = 0; i < parts.length; i++) {
      onProgress({ stage: 'verify', done: i + 1, total: parts.length });
      var check = await PDFLib.PDFDocument.load(parts[i].bytes, { ignoreEncryption: true });
      parts[i].pageCount = check.getPageCount();
      parts[i].ok = parts[i].pageCount === parts[i].to - parts[i].from + 1;
      if (!parts[i].ok) warnings.push('الجزء رقم ' + parts[i].number + ' عدد صفحاته مش مطابق.');
    }

    return {
      totalPages: totalPages,
      totalBytes: bytes.length,
      parts: parts,
      warnings: warnings
    };
  }

  return { splitPdf: splitPdf, DEFAULT_MAX_BYTES: DEFAULT_MAX_BYTES, SMALL_FILE_MAX: SMALL_FILE_MAX };
});
