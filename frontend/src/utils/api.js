export async function parseResponse(res) {
  const text = await res.text();
  let data;

  try {
    data = JSON.parse(text);
  } catch {
    // Diagnose non-JSON responses (HTML error pages, Vercel SSO, server crash)
    if (
      text.includes('Sign in to Vercel') ||
      text.includes('SAML SSO') ||
      text.includes('dpl_') ||
      text.includes('Vercel Authentication')
    ) {
      throw new Error(
        'Vercel Deployment Protection is ACTIVE. To fix: Open Vercel Dashboard -> Settings -> Deployment Protection and disable "Vercel Authentication".'
      );
    }

    if (res.status === 404) {
      throw new Error(
        'Backend API route not found (404). Check vercel.json rewrites and ensure the backend service is deployed and active.'
      );
    }

    if (res.status >= 500) {
      throw new Error(
        `Backend server error (${res.status}). Check Vercel Function logs and ensure required environment variables (TURSO_DATABASE_URL, JWT_SECRET) are configured.`
      );
    }

    throw new Error(
      `Received non-JSON response from server (Status ${res.status}): ${text.slice(0, 100).replace(/\s+/g, ' ')}...`
    );
  }

  // If the server returned an error status with JSON payload
  if (!res.ok) {
    const errorMsg = (data && (data.error || data.message)) || `Server responded with status ${res.status}`;
    const error = new Error(errorMsg);
    error.status = res.status;
    throw error;
  }

  return data;
}
