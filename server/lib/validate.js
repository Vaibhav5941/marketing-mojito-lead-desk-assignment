const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Returns a trimmed string, or null if the value is not text or is too long.
function text(value, max) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : null;
}

const missing = (value) => value === undefined || value === null || value === '';

export function parseEnquiry(input) {
  const body = input ?? {};
  const name = text(body.name, 200);
  const email = text(body.email, 254);
  const message = text(body.message, 5000);
  if (!name || !email || !EMAIL.test(email) || !message) {
    return { error: 'Name, a valid email and a message are required' };
  }

  // Phone and submission id are optional. Some client forms may send a phone number as a number.
  const phone = missing(body.phone) ? '' : text(typeof body.phone === 'number' ? String(body.phone) : body.phone, 40);
  if (phone === null) return { error: 'Phone number is not valid' };
  const submissionId = missing(body.submission_id) ? '' : text(body.submission_id, 100);
  if (submissionId === null) return { error: 'Submission id is not valid' };

  return { value: { name, email, message, phone: phone || null, submissionId: submissionId || null } };
}
