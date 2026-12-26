export interface LiveSkillCase {
  name: string;
  url: string;
  check: (body: string) => boolean;
  method?: string;
  body?: string;
}

export const LIVE_SKILL_CASES: LiveSkillCase[] = [
  {
    name: 'IP_GEO',
    url: 'https://ipinfo.io/8.8.8.8/json',
    check: (body) => { try { return JSON.parse(body).ip === '8.8.8.8'; } catch { return false; } },
  },
  {
    name: 'GITHUB_REPO',
    url: 'https://api.github.com/repos/ZYHUO/nyat-bot',
    check: (body) => { try { return JSON.parse(body).full_name === 'ZYHUO/nyat-bot'; } catch { return false; } },
  },
  {
    name: 'CRYPTO_PRICE',
    url: 'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd&include_24hr_change=true',
    check: (body) => { try { return typeof JSON.parse(body).bitcoin.usd === 'number'; } catch { return false; } },
  },
  {
    name: 'RANDOM_DOG',
    url: 'https://dog.ceo/api/breeds/image/random',
    check: (body) => { try { return typeof JSON.parse(body).message === 'string'; } catch { return false; } },
  },
  {
    name: 'RANDOM_JOKE',
    url: 'https://official-joke-api.appspot.com/random_joke',
    check: (body) => {
      try {
        const value = JSON.parse(body);
        return typeof value.setup === 'string' && typeof value.punchline === 'string';
      } catch { return false; }
    },
  },
  {
    name: 'ECHO_BACK',
    url: 'https://httpbin.org/post',
    method: 'POST',
    body: JSON.stringify({ payload: 'nyatbot post probe' }),
    check: (body) => { try { return JSON.parse(body).data.includes('nyatbot post probe'); } catch { return false; } },
  },
];

export async function probeLiveSkill(testCase: LiveSkillCase, fetchImpl: typeof fetch = fetch): Promise<void> {
  let response: Response;
  try {
    response = await fetchImpl(testCase.url, {
      signal: AbortSignal.timeout(20_000),
      ...(testCase.method ? { method: testCase.method } : {}),
      ...(testCase.body ? { body: testCase.body, headers: { 'Content-Type': 'application/json' } } : {}),
    });
  } catch (error) {
    throw new Error(`${testCase.name}: live network request failed`, { cause: error });
  }
  if (response.status !== 200) {
    throw new Error(`${testCase.name}: live HTTP status ${response.status}`);
  }
  const body = await response.text();
  if (!testCase.check(body)) throw new Error(`${testCase.name}: live response shape mismatch: ${body.slice(0, 120)}`);
}
