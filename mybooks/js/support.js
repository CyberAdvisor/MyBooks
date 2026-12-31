/**
 * Prepare a draft only on request. Never include raw error strings, URLs,
 * identifiers, credentials, book details or reading activity in diagnostics.
 */
const bookSupport = {
  address: 'cyberadvisor@icloud.com',
  types: ['Question', 'Problem', 'Suggestion'],

  prepare(fields, { version, online, syncStatus }) {
    const name = fields.name.trim();
    const email = fields.email.trim();
    const type = fields.type;
    const details = fields.details.trim();
    if (!name) return { field: 'Name', error: 'Enter your name.' };
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { field: 'Email', error: 'Enter a valid contact email address.' };
    if (!bookSupport.types.includes(type)) return { field: 'Type', error: 'Choose Question, Problem or Suggestion.' };
    if (!details || details.length > 2000) return { field: 'Details', error: 'Enter between 1 and 2,000 characters of details.' };
    const body = [
      details, '', 'Name: ' + name, 'Contact email: ' + email, 'Message Type: ' + type,
      '', 'Diagnostics', 'My Books ' + version, 'Connection: ' + (online ? 'Online' : 'Offline'),
      'Sync: ' + syncStatus, '', 'Please check any screenshots or attachments for private information before sending.',
    ].join('\n');
    const encode = (value) => encodeURIComponent(value.replace(/\p{Surrogate}/gu, '�'));
    return { url: 'mailto:' + bookSupport.address + '?subject=' + encode('My Books ' + type) +
      '&body=' + encode(body.replace(/\r?\n/g, '\r\n')) };
  },
};

if (typeof module !== 'undefined' && module.exports) module.exports = bookSupport;
else window.bookSupport = bookSupport;
