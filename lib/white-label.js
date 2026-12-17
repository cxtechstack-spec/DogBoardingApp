// Businesses know the platform behind this app as ConnectXperts ("CX"), a
// white-labelled HighLevel — so no screen, alert or error message they see
// may say GHL / HighLevel / LeadConnector. Hand-written messages already say
// CX; this also covers text that originates from the platform's own API
// (error bodies passed through from a failed request).
const PLATFORM_NAMES = /\b(?:go\s*high\s*level|high\s*level|lead\s*connector(?:hq)?|ghl)\b/gi;

export function whiteLabel(text) {
  return String(text ?? '').replace(PLATFORM_NAMES, 'CX');
}
