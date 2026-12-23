function zone() { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch (_) { return 'UTC'; } }
function last30(timeZone) {
  const today = new Date(), start = new Date(today);
  const day = d => timeZone === 'UTC' ? d.toISOString().slice(0,10) : [d.getFullYear(), String(d.getMonth()+1).padStart(2,'0'), String(d.getDate()).padStart(2,'0')].join('-');
  if (timeZone === 'UTC') start.setUTCDate(start.getUTCDate()-29); else start.setDate(start.getDate()-29);
  return { period:'day', from:day(start), to:day(today) };
}
module.exports = {zone,last30};
