import { describe, expect, it } from 'bun:test';
import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import Comcigan, { buildTimetable, decodeString, decryptPayload, deobfuscate, extractSession, parseCell } from './comcigan';

// Offline tests for comcigan's protocol (bootstrap page as of 2026-11): a synthetic page and payloads built
// the same way the site builds them, so the parser can be checked without the live service.

const XOR_KEY = [102, 118, 74, 63, 45, 53, 116, 79, 62, 81, 33, 59];
const KEY_PARTS = ['664dc70fd3a98dab', '89ea584482d6f0d4', '259977a52779ac2a', '236a27f2ec7ff2ad'];
const AES_KEY = Buffer.from(KEY_PARTS[2] + KEY_PARTS[1] + KEY_PARTS[3] + KEY_PARTS[0], 'hex');

// Same wrapper as the site: each encoded chunk restarts its position counter at 0; a plain chunk is copied as is.
function obfuscate(js: string, seed: number, label = 'hour-obfuscated-v2'): string {
  const encode = (part: string) => [...part].map((ch, i) => (ch.charCodeAt(0) ^ ((seed + i * 13) & 255)).toString(16).padStart(4, '0')).join('');
  const chunks = [
    [0, encode(js.slice(0, 10))],
    [1, ''],
    [0, encode(js.slice(10))],
  ];
  return `/* ${label} */(function(a,k){var s='',i,j,b;for(i=0;i<a.length;i++){if(a[i][0]){s+=a[i][1];continue;}b=a[i][1];for(j=0;j<b.length;j+=4){s+=String.fromCharCode(parseInt(b.substr(j,4),16)^((k+(j/4)*13)&255));}}(0,eval)(s);})(${JSON.stringify(chunks)},${seed});`;
}

function encodeString(text: string): string {
  const bytes = Buffer.from(new TextEncoder().encode(text)); // ASCII-only in tests, identical in EUC-KR
  for (let i = 0; i < bytes.length; i++) bytes[i] ^= XOR_KEY[i % XOR_KEY.length];
  return bytes.toString('base64');
}

function encrypt(text: string, prefix = '2448', key = AES_KEY): string {
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  const ciphertext = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const encoding = prefix === 'enc1' ? 'hex' : 'base64';
  const head = [prefix, iv.toString(encoding), ciphertext.toString(encoding)].join(':');
  const tag = createHmac('sha256', createHash('sha256').update(key).digest()).update(head).digest(encoding);
  return `${head}:${tag}`;
}

const INNER = [
  `function ptq8(sc, success) {var s7='29658l'+encodeURIComponent(sc);    return $.ajax({        url:'./304718', method:Qa, contentType:'text/plain; charset=UTF-8',        data:encodeURIComponent(btoa(s7+'_2448')),        headers:{'X-Hour-Token':window.__HourRequestToken || ''},        dataType:'text', success:success    });}`,
  `function s2MN(sc, sc2, da1, r, success) {    var s7=sc+sc2,s8=s7+'_'+da1;    return $.ajax({        url:'./304718', method:Qa, contentType:'text/plain; charset=UTF-8',        data:btoa(s8+'_'+r+'_2448'),        headers:{'X-Hour-Token':window.__HourRequestToken || ''},        dataType:'text', success:success    });}`,
  `function EI28(data) {        if(data==undefined || data==='') return '';        var a1=String.fromCharCode(${XOR_KEY.join(',')});        var a2=atob(data);}`,
  `var key=CryptoJS.enc.Hex.parse((function(a){return a[2]+a[1]+a[3]+a[0];})(['${KEY_PARTS.join("','")}']));`,
].join('');
function makePage(fields: { original: string; daily: string; teachers: string; subjects: string }): string {
  const outer = [
    `function sc_disp(sc){var k=6436;var r=Math.floor(data[i][0]/k)+2;KnC4('36228_',sc,1,'0');}`,
    `function FHL728(자료,학년,반){Js9m=Ih67(자료.${fields.original}[학년][반][요일][교시]);L18I=Ih67(자료.${fields.daily}[학년][반][요일][교시]);var ma=baSplit(L18I,Js9m,자료.변경알림);성명=v7qt(자료.${fields.teachers}[th]);과목명=W0jn(자료.${fields.subjects}[sb]);}`,
    obfuscate(INNER, 77, 'hour-ajax-obfuscated-v1'),
    `KnC4('36228_',storage.sc,1,'1');`,
  ].join('');
  return `<html><script>window.__HourRequestToken='1F8765EDEB5C';</script><script></script><script>${obfuscate(outer, 191)}</script></html>`;
}

const PAGE = makePage({ original: 'ZQJ629', daily: 'WQG871', teachers: 'FPR617', subjects: 'MSV398' });

describe('comcigan protocol', () => {
  it('deobfuscates nested layers', () => {
    const js = deobfuscate(obfuscate(`a();${obfuscate('b();', 5)}c();`, 9));
    expect(js).toBe('a();b();c();');
  });

  it('reads the session from the bootstrap page', () => {
    const session = extractSession(PAGE, 'HourSession4082S=abc');
    expect(session).toMatchObject({
      token: '1F8765EDEB5C',
      cookie: 'HourSession4082S=abc',
      endpoint: '304718',
      suffix: '2448',
      searchPrefix: '29658',
      timetablePrefix: '36228_',
      xorKey: XOR_KEY,
      schoolIndexDivisor: 6436,
      fields: { teachers: 'FPR617', subjects: 'MSV398', original: 'ZQJ629', daily: 'WQG871' },
    });
    expect(session.aesKey.equals(AES_KEY)).toBe(true);
  });

  it('fails clearly when the page changes', () => {
    expect(() => extractSession('<html><script>nothing here</script></html>')).toThrow('comcigan: could not find');
  });

  it('decrypts base64 and hex payloads and rejects a bad tag', () => {
    expect(decryptPayload(encrypt('{"학교검색":[]}'), AES_KEY)).toBe('{"학교검색":[]}');
    expect(decryptPayload(`${encrypt('hello', 'enc1')}\0\0`, AES_KEY)).toBe('hello');
    const tampered = encrypt('hello').replace(/:[^:]+$/, `:${Buffer.alloc(32).toString('base64')}`);
    expect(() => decryptPayload(tampered, AES_KEY)).toThrow('authentication failed');
    expect(() => decryptPayload('Failed', AES_KEY)).toThrow('not encrypted');
  });

  it('decodes XOR-ed strings', () => {
    expect(decodeString(encodeString('2026-11-30'), XOR_KEY)).toBe('2026-11-30');
    expect(decodeString(undefined, XOR_KEY)).toBe('');
  });

  it('splits cells into subject and teacher', () => {
    expect(parseCell(10009)).toEqual({ teacher: 9, subject: 10, marked: false });
    expect(parseCell('>1033004')).toEqual({ teacher: 4, subject: 1033, marked: true });
    expect(parseCell(undefined)).toEqual({ teacher: 0, subject: 0, marked: false });
  });

  it('builds the timetable with change markers', () => {
    const session = extractSession(PAGE);
    const subjects = [2, encodeString('KOR'), encodeString('MATH')];
    const teachers = ['', encodeString('Kim*'), encodeString('Lee*')];
    // grade 1, class 1, Monday: period 1 unchanged, period 2 changed (original MATH/Lee -> KOR/Kim), period 3 empty
    const day = (cells: (number | string)[]) => [cells.length, ...cells];
    const data = {
      분리: 1000,
      변경알림: 1,
      FPR617: teachers,
      MSV398: subjects,
      ZQJ629: [1, [1, [5, day([1001, 2002, 0])]]],
      WQG871: [1, [1, [5, day([1001, '>1001', 0])]]],
    };
    const [[[monday]]] = buildTimetable(data, session);
    expect(monday).toEqual([
      { subject: 'KOR', teacher: 'Kim', changed: false },
      { subject: 'KOR', teacher: 'Kim', changed: true, originalSubject: 'MATH', originalTeacher: 'Lee' },
      { subject: '없음', teacher: '없음', changed: false },
    ]);
  });
});

describe('comcigan retries', () => {
  it('does not reload and retry a timed-out request', async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls++;
      if (String(input).endsWith('/st')) return new Response(PAGE, { headers: { 'set-cookie': 'HourSession4082S=abc' } });
      const error = new Error('timed out');
      error.name = 'TimeoutError';
      throw error;
    }) as unknown as typeof fetch;
    try {
      const client = new Comcigan();
      await expect(client.getTimetable(41896)).rejects.toMatchObject({ name: 'TimeoutError' });
      expect(calls).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('retries once when timetable fields are missing so a rotated bootstrap page can recover', async () => {
    const originalFetch = globalThis.fetch;
    const rotatedPage = makePage({ original: 'ORIG777', daily: 'DAILY888', teachers: 'TEAC999', subjects: 'SUBJ555' });
    const rotatedData = {
      분리: 1000,
      변경알림: 1,
      TEAC999: ['', encodeString('Kim')],
      SUBJ555: [2, encodeString('KOR')],
      ORIG777: [1, [1, [5, [1, 0]]]],
      DAILY888: [1, [1, [5, [1, 1001]]]],
    };
    let calls = 0;
    let timetableRequests = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls++;
      if (String(input).endsWith('/st')) {
        return new Response(calls === 1 ? PAGE : rotatedPage, { headers: { 'set-cookie': 'HourSession4082S=abc' } });
      }
      timetableRequests++;
      return new Response(encrypt(timetableRequests === 1 ? '{}' : JSON.stringify(rotatedData)));
    }) as unknown as typeof fetch;
    try {
      const client = new Comcigan();
      const timetable = await client.getTimetable(41896);
      expect(calls).toBe(4);
      expect(timetableRequests).toBe(2);
      expect(timetable[0][0][0][0]).toMatchObject({ subject: 'KOR', teacher: 'Kim' });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
