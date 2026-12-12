const dateFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
});

/** The business date is local to Shanghai. Instants are still stored as UTC. */
export const shanghaiDay = (now = Date.now()) => dateFormat.format(new Date(now));
