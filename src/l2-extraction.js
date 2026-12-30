// L2 independent extraction ladder (adapted from scheme2 extraction v2)
// Must produce results that can differ from L1 on the same input

const CODE_KW = /\b(?:code|verification|confirm|otp|pin|passcode|token|验证码|确认码)\b/i;
const STRONG_KW = /\b(?:your code is|verification code|confirmation code|use code|enter code|code:|您的验证码|确认码为)\b/i;
const NONCODE_CTX = /\b(?:order|invoice|ticket|reference|tracking|confirmation)\s*(?:number|#|no\.|id)/i;

function normalize(text) {
  return text.replace(/\s+/g, ' ').trim();
}

function extractCodesL2(text) {
  const t = normalize(text);
  const out = [];
  
  // hyphen-chain words (high confidence)
  const chainRe = /\b([A-Z0-9]{2,4}(?:-[A-Z0-9]{2,4}){1,3})\b/g;
  const chainSpans = [];
  for (const m of t.matchAll(chainRe)) {
    const code = m[1];
    const plain = code.replace(/-/g, '');
    if (plain.length >= 4 && plain.length <= 12) {
      chainSpans.push([m.index, m.index + code.length]);
      const ctx = t.slice(Math.max(0, m.index - 40), m.index + code.length + 10);
      if (CODE_KW.test(ctx)) {
        out.push({ code: plain, confidence: 'high', context: ctx });
      }
    }
  }

  // digit sequences with spaces (high confidence when keyword present)
  const spacedDigitRe = /\b(\d[\d\s]{4,9}\d)\b/g;
  for (const m of t.matchAll(spacedDigitRe)) {
    const raw = m[1];
    if (!/\s/.test(raw)) continue;
    const digits = raw.replace(/\s/g, '');
    if (digits.length >= 4 && digits.length <= 8) {
      const ctx = t.slice(Math.max(0, m.index - 45), m.index + raw.length + 10);
      if (CODE_KW.test(ctx)) {
        out.push({ code: digits, confidence: 'high', context: ctx });
      }
    }
  }

  // keyword-proximal alphanumeric tokens
  const tokenRe = /(?<![A-Za-z0-9])([A-Za-z0-9](?:[A-Za-z0-9-]{2,8}[A-Za-z0-9])?)(?![A-Za-z0-9])/g;
  for (const m of t.matchAll(tokenRe)) {
    if (chainSpans.some(([s, e]) => m.index >= s && m.index < e)) continue;
    
    let tok = m[1];
    const hasLetter = /[A-Za-z]/.test(tok);
    const hasDigit = /\d/.test(tok);
    if (!hasDigit) continue;

    let plain = tok.replace(/-/g, '');
    // Google-style prefix removal
    if (/^[A-Z]-\d{6}$/.test(tok) && tok.includes('-')) {
      plain = plain.slice(1);
    }
    
    if (plain.length < 4 || plain.length > 8) continue;
    if (/^(19|20)\d{6}$/.test(plain)) continue;

    const ctx = t.slice(Math.max(0, m.index - 42), m.index + tok.length + 42);
    
    // alphanumeric needs strong keyword, digit-only needs any code keyword
    if (hasLetter) {
      if (!STRONG_KW.test(ctx)) continue;
    } else {
      if (!CODE_KW.test(ctx)) continue;
    }

    if (/^\d+(digit|digits)$/i.test(plain)) continue;
    
    // amount pattern check
    const before = t.slice(Math.max(0, m.index - 3), m.index);
    const after = t.slice(m.index + tok.length, m.index + tok.length + 3);
    if (/[$¥€£]\s*$/.test(before) || /^\.\d{2}/.test(after)) continue;

    if (!out.some(c => c.code === plain)) {
      out.push({ code: plain, confidence: 'high', context: ctx });
    }
  }

  // standalone 6-digit (medium confidence)
  const sixDigitRe = /(?<!\d)(\d{6})(?!\d)/g;
  for (const m of t.matchAll(sixDigitRe)) {
    const ctx = t.slice(Math.max(0, m.index - 45), m.index + 6 + 15);
    if (NONCODE_CTX.test(ctx) && !CODE_KW.test(ctx)) continue;
    if (!out.some(c => c.code === m[1])) {
      out.push({ code: m[1], confidence: 'medium', context: ctx });
    }
  }

  return out;
}

const URL_RE = /https?:\/\/[^\s"'<>\)\]]+/g;
const ACTION_KW = /confirm|verify|activate|magic|reset|opt[_-]?in|validate|secure-link|确认|验证|激活/i;

function extractLinksL2(text, html = '') {
  const combined = normalize(text + ' ' + (html || ''));
  const seen = new Set();
  const links = [];
  
  for (const m of combined.matchAll(URL_RE)) {
    let url = m[0].replace(/[.,;]+$/, '');
    if (!seen.has(url)) {
      seen.add(url);
      links.push(url);
    }
  }
  
  return links;
}

function pickActionLinkL2(links, text, html = '') {
  // Check anchor text first
  if (html) {
    const anchorRe = /href="([^"]+)"[^>]*>(.*?)<\/a>/gis;
    for (const m of html.matchAll(anchorRe)) {
      const href = m[1];
      const txt = m[2].replace(/<[^>]+>/g, '');
      if (ACTION_KW.test(txt) && !/unsubscribe/i.test(txt) && !href.includes('p.gif')) {
        return href.replace(/&amp;/g, '&');
      }
    }
  }
  
  // URL-embedded action keyword
  for (const link of links) {
    if (ACTION_KW.test(link)) {
      return link;
    }
  }
  
  // Single link with action keyword in text
  if (links.length === 1 && /confirm|verify|activate|click|确认|验证/i.test(text)) {
    const url = links[0];
    const rest = url.split('://')[1] || url;
    const path = rest.split('/')[1] || '';
    if (path.replace(/[?#]/g, '').trim()) {
      return url;
    }
  }
  
  return null;
}

export function l2Extract(text, html = '') {
  const codeResults = extractCodesL2(text);
  const links = extractLinksL2(text, html);
  const actionLink = pickActionLinkL2(links, text, html);
  
  const highCodes = codeResults.filter(c => c.confidence === 'high').map(c => c.code);
  const mediumCodes = codeResults.filter(c => c.confidence === 'medium').map(c => c.code);
  
  let code = null;
  let code_conf = 'none';
  let candidates = [];
  
  if (highCodes.length === 1) {
    code = highCodes[0];
    code_conf = 'high';
    candidates = highCodes;
  } else if (highCodes.length > 1) {
    code = null;
    code_conf = 'conflict';
    candidates = highCodes;
  } else if (mediumCodes.length > 0) {
    code = null;
    code_conf = 'medium_only';
    candidates = mediumCodes;
  }
  
  return {
    code,
    code_conf,
    candidates,
    links,
    link: actionLink,
    extraction_consistent: true // will be set by comparison with L1
  };
}
