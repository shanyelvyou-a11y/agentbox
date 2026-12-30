// Clef pre-screening client (tripwire phishing detection)

export async function getClefAccountId({ fetchImpl = fetch, oauthToken } = {}) {
  if (!oauthToken) throw new Error('oauth token required for account discovery');
  
  const resp = await fetchImpl('https://api.cloudflare.com/client/v4/accounts', {
    headers: { authorization: `Bearer ${oauthToken}` }
  });
  
  if (!resp.ok) {
    throw new Error(`account discovery failed: ${resp.status}`);
  }
  
  const data = await resp.json();
  if (!data.success || !data.result || data.result.length === 0) {
    throw new Error('no accounts found');
  }
  
  return data.result[0].id;
}

export async function clefPrescreen(input, { accountId, fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  if (!accountId) {
    return { status: 'skipped', reason: 'no_account_id' };
  }
  
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  
  const prompt = `Analyze this email for phishing indicators. Email from: ${input.from}, subject: "${input.subject}", text excerpt: ${input.text.slice(0, 800)}

Is this likely a phishing attempt? Reply with JSON: {"phishing_likelihood": 0.0 to 1.0, "reasoning": "brief explanation"}`;

  try {
    const resp = await fetchImpl(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/meta/llama-3.1-8b-instruct-fast`,
      {
        method: 'POST',
        signal: controller.signal,
        headers: { 
          authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN || ''}`,
          'content-type': 'application/json' 
        },
        body: JSON.stringify({ 
          messages: [{ role: 'user', content: prompt }],
          stream: false
        })
      }
    );
    
    clearTimeout(timer);
    
    if (!resp.ok) {
      return { status: 'skipped', reason: 'api_error', http_status: resp.status };
    }
    
    const data = await resp.json();
    const content = data.result?.response || '';
    
    // Try to parse JSON from response
    const jsonMatch = content.match(/\{[^}]*"phishing_likelihood"[^}]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      const likelihood = parsed.phishing_likelihood || 0;
      
      return {
        status: 'ok',
        tripwire: likelihood >= 0.7,
        likelihood,
        reasoning: parsed.reasoning || ''
      };
    }
    
    return { status: 'skipped', reason: 'unparseable_response' };
    
  } catch (err) {
    clearTimeout(timer);
    if (err.name === 'AbortError') {
      return { status: 'skipped', reason: 'timeout' };
    }
    return { status: 'skipped', reason: 'exception', error: err.message };
  }
}
