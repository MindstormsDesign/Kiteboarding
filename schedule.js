'use strict';
// The dashboard owns authentication, lesson requests and writes. This view keeps
// its cursor and filters in memory, never a separate local copy of bookings.
function createLessonCalendar({
  $, state, esc, fmt, dayKey, parseDate, addDays, pad, isOpen, isActive, instKey, icClass,
  fmtDay, phoneLink, mailLink, giftPill, jetskiPill, lessonTime, lengthLabel,
  demo, tz, hasGoogle, showGoogleCalendar, reloadGoogleCalendar, getName, syncName,
  demoCalendar, calendarCall, saveTeam, rememberTeam, renderKeepFocus, openManage
}) {
  const spots = {
    // Two sides of the same causeway, so they share one forecast point.
    'Skyway East': '27.646,-82.676',
    'Skyway West': '27.646,-82.676',
    'Fort De Soto': '27.626,-82.713',
    'Lassing Park': '27.748,-82.633',
    'Fred Howard Park': '28.153,-82.805'
  };
  const panel = $('schedule'), grid = $('sched-grid'), dialog = $('sched-dialog');
  const form = $('sched-form'), field = form.elements;
  const coarse = matchMedia('(pointer: coarse)');
  const small = matchMedia('(max-width: 760px)');
  const clock = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });
  function eastern(instant = new Date()) {
    const t = Object.fromEntries(clock.formatToParts(instant).map(p => [p.type, p.value]));
    return { date: `${t.year}-${t.month}-${t.day}`, minute: +t.hour * 60 + +t.minute };
  }
  const today = () => parseDate(eastern().date);
  const lastDay = () => dayKey(addDays(today(), 119));
  const inWindow = key => key >= eastern().date && key <= lastDay();
  const weekStart = d => addDays(d, -d.getDay());
  const range = (d, count) => Array.from({ length: count }, (_, i) => addDays(d, i));
  const longDate = d => fmt(d, { weekday: 'long', month: 'short', day: 'numeric' });
  const shortDay = d => fmt(d, { weekday: 'short' });
  const mins = s => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
  const hhmm = n => pad(Math.floor(n / 60)) + ':' + pad(n % 60);
  const time = n => (Math.floor(n / 60) % 12 || 12) + (n % 60 ? ':' + pad(n % 60) : '') + (n % 1440 < 720 ? ' AM' : ' PM');
  const short = n => time(n).replace(' AM', 'a').replace(' PM', 'p');
  const count = n => n + (n === 1 ? ' lesson' : ' lessons');
  const option = (v, label = v) => `<option value="${esc(v)}">${esc(label)}</option>`;
  const names = () => [...new Set([...state.model.calendars, ...state.model.events.map(e => e.instructor)])].sort();
  const open = l => l && l.name && !l.removed && isActive(l) && isOpen(l.status);
  // No longer offered, but still shown on lessons already booked there.
  const oldSpots = { 'Skyway': '27.646,-82.676' };
  const spotPoint = s => spots[s] || oldSpots[s];
  const spotOptions = Object.keys(spots).map(s => option(s)).join('');
  $('sched-spot').innerHTML = spotOptions;
  field.spot.innerHTML = option('', 'Decide later') + spotOptions;
  let view = small.matches ? 'day' : 'week', cursor = today(), filter = '';
  let editing = null, busy = false, drag = null, dragEnded = 0, undoMove = null, tick, lastGrid = '';
  let forecast = {}, windPending = false, request = 0, weatherFetch;
  const windSite = () => $('sched-spot').value;
  const selected = () => dayKey(cursor);

  // A short, readable note per change uses the existing shared Notes tab.
  // Google keeps the event ID across a time change, but issues a new one
  // when the team moves a lesson to a different instructor's calendar.
  const marker = e => '[KSP:' + encodeURIComponent(e.event) + ']';
  const cleanNotes = s => s.replace(/ \[KSP:[^\]\n]+\]$/gm, '');
  function plan(e, notes) {
    const line = String(notes || '').split('\n').find(row => row.endsWith(marker(e)));
    if (!line) return { spot: e.spot || '', hold: !!e.hold };
    const parts = cleanNotes(line).split(' · ');
    return { spot: Object.hasOwn(spots, parts.at(-2)) || Object.hasOwn(oldSpots, parts.at(-2)) ? parts.at(-2) : '', hold: parts.at(-1) === 'Wind hold' };
  }
  function planNote(e, spot, hold) {
    return `Lesson ${e.start.replace('T', ' ')} ET · ${e.instructor} · ${spot || 'Decide later'} · ${hold ? 'Wind hold' : 'Scheduled'} ${marker(e)}`;
  }

  // At the coast, use the NWS grid rather than a land-only text forecast.
  // Each series may combine several hours with the same value.
  function unpack(series) {
    const out = {};
    for (const row of series.values) {
      if (!Number.isFinite(row.value)) continue;
      const [start, duration] = row.validTime.split('/');
      const span = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(duration);
      if (!span || !Number.isFinite(Date.parse(start))) continue;
      const hours = +(span[1] || 0) * 24 + +(span[2] || 0) + +(span[3] || 0) / 60;
      for (let h = 0; h < Math.min(hours, 240); h++) {
        const t = eastern(new Date(Date.parse(start) + h * 3600000));
        (out[t.date] ||= {})[Math.floor(t.minute / 60)] = row.value;
      }
    }
    return out;
  }
  async function weather(url, signal, retry = true) {
    if (!url.startsWith('https://api.weather.gov/')) throw Error('Unknown forecast source');
    try {
      const r = await fetch(url, { signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!r.ok) throw Error('Forecast unavailable');
      return (await r.json()).properties;
    } catch (err) {
      if (signal.aborted || !retry) throw err;
      await new Promise(resolve => setTimeout(resolve, 2200));
      return weather(url,signal,false);
    }
  }
  async function refreshWind() {
    const site = windSite(), seq = ++request;
    forecast = {};
    windPending = true;
    renderWind();
    weatherFetch?.abort();
    const controller = weatherFetch = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 19000);
    try {
      if (demo) {
        range(today(), 7).forEach((d, i) => {
          const slots = forecast[dayKey(d)] = {};
          for (let h = 0; h < 24; h++) {
            slots[h] = { speed: 11 + Math.round(5 * Math.sin((h - 10) / 2 + i)) + Object.keys(spots).indexOf(site), dir: 45 + i * 22.5 };
          }
        });
        return;
      }
      const point = await weather('https://api.weather.gov/points/' + spots[site], controller.signal);
      const data = await weather(point.forecastGridData, controller.signal);
      if (seq !== request) return;
      const factor = { 'km_h-1': 1 / 1.852, 'm_s-1': 1.94384, kt: 1, 'mi_h-1': 0.868976 }[data.windSpeed.uom.split(':').pop()];
      if (!factor) return;
      const speed = unpack(data.windSpeed), dir = unpack(data.windDirection);
      for (const [date, hours] of Object.entries(speed)) {
        forecast[date] = {};
        for (const [h, value] of Object.entries(hours)) {
          forecast[date][h] = { speed: Math.round(value * factor), dir: dir[date]?.[h] };
        }
      }
    } catch {
      // A forecast outage must never prevent scheduling or imply calm winds.
    } finally {
      clearTimeout(timeout);
      if (seq === request && state.model) {
        windPending = false;
        renderWind();
        if (dialog.open) review();
      }
    }
  }
  const compass = deg => Number.isFinite(deg)
    ? 'N NNE NE ENE E ESE SE SSE S SSW SW WSW W WNW NW NNW'.split(' ')[Math.round(deg / 22.5) % 16] : '';
  function renderWind() {
    const hours = forecast[selected()] || {};
    const samples = [8, 10, 12, 14, 16, 18];
    const speeds = samples.map(h => hours[h]?.speed).filter(Number.isFinite);
    const link = 'https://forecast.weather.gov/MapClick.php?lat=' + spots[windSite()].replace(',', '&lon=');
    const source = demo ? 'Sample wind · kt' : `<a target="_blank" rel="noopener noreferrer" href="${link}">NWS forecast ↗</a> · kt`;
    if (!speeds.length) {
      const msg = windPending ? 'Loading forecast…' : Object.keys(forecast).length ? 'No wind data for this date.' : 'Wind data unavailable.';
      $('sched-wind').innerHTML = `<div class="sched-no-wind">${msg}</div><div class="sched-source">${source}
        ${!windPending && !Object.keys(forecast).length ? '<button data-retry>Retry</button>' : ''}</div>`;
      return;
    }
    // Plot only contiguous observations, with a zero baseline.
    const peak = Math.max(...speeds, 1);
    const points = samples.map((h, i) => hours[h] ? `${20 + 40 * i},${46 - hours[h].speed / peak * 38}` : null);
    let paths = '';
    points.forEach((p, i) => {
      if (!p) return;
      if (points[i - 1]) paths += `<path d="M${points[i-1]} L${p} V50 H${20 + (i-1)*40} Z" fill="url(#sched-fade)"/><path d="M${points[i-1]} L${p}" fill="none" stroke="currentColor" stroke-width="2"/>`;
      paths += `<circle cx="${p.split(',')[0]}" cy="${p.split(',')[1]}" r="3" stroke="#112139" stroke-width="1.2" fill="currentColor"/>`;
    });
    $('sched-wind').innerHTML = `<svg class="sched-plot" aria-hidden="true" viewBox="0 0 240 50" preserveAspectRatio="none">
      <defs><linearGradient id="sched-fade" x2="0" y2="1"><stop stop-color="#4fd8ff" stop-opacity=".34"/><stop offset="1" stop-color="#4fd8ff" stop-opacity="0"/></linearGradient></defs>
      ${paths}</svg><div class="sched-samples">${samples.map(h => `<div><b>${hours[h]?.speed ?? '–'}</b><span>${compass(hours[h]?.dir) || '–'}</span>${short(h*60)}</div>`).join('')}</div>
      <div class="sched-source">${source}<span>Wind from · ET</span></div>`;
  }

  function candidates(d) {
    const m = state.model, key = dayKey(d);
    if (key < eastern().date) return [];
    const taken = new Set(m.events.filter(e => e.start.startsWith(key)).map(e => e.id));
    return [...(m.days[key] || []), ...m.weekly[d.getDay()]].filter(({ lesson: l }) => {
      if (taken.has(l.id) || !open(l) || (filter && l.instructor && instKey(l.instructor) !== instKey(filter))) return false;
      taken.add(l.id);
      return true;
    });
  }
  function renderAside() {
    $('sched-date').textContent = longDate(cursor);
    renderWind();
    const list = candidates(cursor);
    $('sched-count').textContent = list.length;
    $('sched-students').innerHTML = list.map(({ lesson: l, weekly, alt, label }) => {
      const text = [l.client === 'Travel' ? 'Travel' : '', weekly ? l.availText : alt ? 'Alternate date' : 'Requested', label, l.jetski ? 'Jet ski' : ''].filter(Boolean).join(' · ');
      const initials = l.name.split(/\s+/).slice(0,2).map(s => s[0]).join('').toUpperCase();
      return `<button class="sched-person ${icClass(l)}" data-student="${l.idx}" title="${esc(text)}" ${canSchedule(selected()) ? '' : 'disabled'}>
        <span class="sched-avatar">${esc(initials)}</span><span><strong>${esc(l.name)}</strong><small>${esc(text)}</small></span>
        <span aria-hidden="true">+</span></button>`;
    }).join('') || '<p>No matching requests for this day.</p>';
  }
  const canSchedule = key => state.model.calendars.length > 0 && inWindow(key);
  const entries = () => entriesAll().filter(e => !filter || e.instructor === filter);
  function entriesAll() {
    return state.model.events.map(e => {
      const l = state.model.byId[e.id], start = mins(e.start.slice(11)), end = start + +e.minutes;
      return { ...e, ...plan(e, l ? l.teamNotes : isQuick(e.id) ? quickClient(e.id, e.student).teamNotes : ''), key: e.start.slice(0,10), from: start, end,
        student: e.student || l?.name || 'Lesson', ski: !!l?.jetski };
    }).sort((a,b) => a.start.localeCompare(b.start));
  }
  function eventButton(e, mode, style = '') {
    const when = short(e.from) + '–' + short(e.end);
    const details = [e.instructor, e.spot, e.hold ? 'Wind hold' : '', e.ski ? 'Jet ski' : ''].filter(Boolean);
    const title = esc([e.student, when, ...details].join(' · '));
    const text = mode === 'month' ? `<span>${short(e.from)} ${esc(e.student)}${e.hold ? ' · Hold' : ''}</span>` :
      `<b>${esc(e.student)}</b><span>${when}</span><span class="sched-who">${esc(e.instructor)}</span>
        ${e.hold || e.ski ? `<em>${[e.hold && 'Wind hold', e.ski && 'Jet ski'].filter(Boolean).join(' · ')}</em>` : ''}
        ${e.spot ? `<span>${esc(e.spot)}</span>` : ''}`;
    return `<button class="sched-event ${mode === 'time' && +e.minutes <= 60 ? 'is-short' : ''} ${icClass(e)} ${e.hold ? 'on-hold' : ''}" data-edit="${esc(e.event)}"
      title="${title}" aria-label="${title}" draggable="false" style="${style}">${text}</button>`;
  }

  // Pack overlapping lessons side by side within each connected time range.
  function blocks(list, start, px) {
    const groups = [];
    for (const item of list) {
      let g = groups.at(-1);
      if (!g || item.from >= g.end) {
        g = { end: 0, lanes: [], items: [] };
        groups.push(g);
      }
      let lane = g.lanes.findIndex(until => until <= item.from);
      if (lane < 0) lane = g.lanes.length;
      g.lanes[lane] = item.end;
      g.end = Math.max(g.end, item.end);
      g.items.push({ item, lane });
    }
    return groups.map(g => g.items.map(({ item, lane }) => {
      const width = 100 / g.lanes.length;
      return eventButton(item, 'time', `top:${(item.from-start)*px+1}px;height:${Math.max(19,(item.end-item.from)*px-2)}px;left:calc(${lane*width}% + 2px);width:calc(${width}% - 4px)`);
    }).join('')).join('');
  }
  const PX = 0.9; // calendar pixels per minute
  function timeline(days, list) {
    const dayMode = view === 'day';
    const instructors = filter ? [filter] : names();
    const cols = dayMode && instructors.length ? instructors.map(name => ({ d: cursor, name })) : days.map(d => ({ d }));
    const start = Math.min(420, ...list.map(e => Math.floor(e.from/60)*60));
    const end = Math.max(1200, ...list.map(e => Math.ceil(e.end/60)*60));
    const ticks = Array.from({length: (end-start)/60}, (_, i) => start + 60*i);
    const px = PX;
    const times = ticks.map(t => `<span>${time(t)}</span>`).join('');
    const now = eastern();
    const columns = cols.map(({d, name}) => {
      const key = dayKey(d), active = key === selected(), current = key === now.date;
      const allowed = canSchedule(key) && (!name || state.model.calendars.includes(name));
      const events = list.filter(e => e.key === key && (!name || e.instructor === name));
      const heading = name ? `<div class="sched-coach ${icClass({instructor:name})}"><i class="dot"></i>${esc(name)}</div>` :
        `<button data-date="${key}" aria-pressed="${active}" aria-label="${esc(longDate(d))}"><span>${shortDay(d)}</span><b>${d.getDate()}</b></button>`;
      const slots = ticks.map(t => `<button class="sched-slot" data-minute="${t}" data-preview="+ ${short(t)}" aria-label="New lesson · ${esc(longDate(d))} · ${time(t)} ${esc(name)}" ${allowed ? '' : 'disabled'}></button>`).join('');
      return `<div class="sched-column ${current ? 'is-today' : ''} ${active && !dayMode ? 'is-selected' : ''} ${inWindow(key) ? '' : 'is-out'}">
        <div class="sched-colhead">${heading}</div>
        <div class="sched-track" data-day="${key}" data-coach="${esc(name || '')}">
          ${slots}${blocks(events, start, px)}
          ${current ? `<div class="sched-now" hidden data-start="${start}" data-end="${end}" data-scale="${px}"></div>` : ''}
        </div></div>`;
    }).join('');
    return `<div class="sched-timeline ${dayMode ? 'one-day' : ''}" style="--cols:${cols.length};--hour:${60*px}px">
      <div class="sched-axis"><div class="sched-colhead">ET</div>${times}</div>${columns}</div>`;
  }
  function updateNow() {
    const now = eastern();
    panel.querySelectorAll('.sched-now').forEach(el => {
      const t = el.dataset;
      el.hidden = now.minute < +t.start || now.minute >= +t.end || el.parentElement.dataset.day !== now.date;
      el.style.top = (now.minute - +t.start) * +t.scale + 'px';
    });
  }
  function monthGrid(days, list) {
    const head = days.slice(0,7).map(d => `<div class="sched-dow">${shortDay(d)}</div>`).join('');
    return `<div class="sched-month">${head}${days.map(d => {
      const k = dayKey(d), events = list.filter(e => e.key === k);
      return `<div data-day="${k}" class="sched-cell ${k === eastern().date ? 'is-today' : ''} ${k === selected() ? 'is-selected' : ''} ${d.getMonth() !== cursor.getMonth() || !inWindow(k) ? 'is-out' : ''}">
        <button data-date="${k}" aria-label="${esc(longDate(d))}, ${count(events.length)}" aria-pressed="${k === selected()}"><b>${d.getDate()}</b></button>
        <div>${events.slice(0,3).map(e => eventButton(e,'month')).join('')}
        ${events.length > 3 ? `<button class="sched-more" data-day-view="${k}">+${events.length - 3} more</button>` : ''}</div>
        <div class="sched-dots">${events.slice(0,3).map(e => `<i class="dot ${icClass(e)}"></i>`).join('')}</div></div>`;
    }).join('')}</div>`;
  }
  function agenda(days, list) {
    const html = days.map(d => {
      const k = dayKey(d), events = list.filter(e => e.key === k);
      if (view === 'agenda' && !events.length) return '';
      return `<div class="sched-group ${k === selected() ? 'is-selected' : ''}">
        <div><button data-date="${k}">${esc(longDate(d))}</button>
        ${canSchedule(k) ? `<button data-new="${k}" aria-label="Add lesson on ${esc(longDate(d))}">＋</button>` : ''}</div>
        ${events.map(e => eventButton(e, 'agenda')).join('') || `<small>${inWindow(k) ? 'No dashboard lessons' : 'Outside booking window'}</small>`}</div>`;
    }).join('');
    return `<div class="sched-list">${html || '<p>No upcoming lessons match this view.</p>'}</div>`;
  }
  function render() {
    if (!state.model) return;
    stopDrag();
    panel.hidden = false;
    if (filter && !names().includes(filter)) filter = '';
    const key = selected(), y = cursor.getFullYear(), m = cursor.getMonth(), list = entries();
    const first = weekStart(new Date(y,m,1)), last = new Date(y,m+1,0);
    const week = range(weekStart(cursor),7);
    let label, dates;
    if (view === 'month') {
      dates = range(first, 7*Math.ceil((new Date(y,m,1).getDay()+last.getDate())/7));
      label = fmt(cursor, {month:'long', year:'numeric'});
    } else if (view === 'week') {
      dates = week;
      label = fmt(week[0], {month:'short',day:'numeric'}) + ' – ' +
        fmt(week[6], {month:week[6].getMonth() !== week[0].getMonth() ? 'short' : undefined, day:'numeric'}) + ', ' + week[6].getFullYear();
    } else if (view === 'agenda') {
      dates = range(cursor, 120);
      label = 'From ' + fmtDay(cursor, true);
    } else {
      dates = [cursor];
      label = fmt(cursor, {weekday:'short', month:'short',day:'numeric',year:'numeric'});
    }
    const from = dayKey(dates[0]), to = dayKey(dates.at(-1));
    const shown = list.filter(e => e.key >= from && e.key <= to);
    const total = view === 'month' ? shown.filter(e => e.key.slice(0,7) === key.slice(0,7)) : shown;
    const hours = Math.round(total.reduce((sum,e) => sum + Number(e.minutes),0) / 6) / 10;
    const holds = total.filter(e => e.hold).length;
    const cals = names();
    $('sched-range').textContent = label;
    $('sched-jump').value = key;
    $('sched-new').disabled = !state.model.calendars.length;
    $('sched-google').hidden = demo || !hasGoogle;
    $('sched-views').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', b.dataset.view === view));
    $('sched-team').innerHTML = ['', ...cals].map(n => `<button class="${icClass({instructor:n})}" data-filter="${esc(n)}" aria-pressed="${filter === n}">${n ? '<i class="dot"></i>' : ''}${esc(n || 'All')}</button>`).join('');
    $('sched-total').textContent = count(total.length) + ' · ' + hours + (hours === 1 ? ' hr' : ' hrs') + (holds ? ' · ' + holds + ' on hold' : '');
    const isList = view === 'agenda' || (small.matches && view === 'week');
    $('sched-hint').textContent = isList ? 'Select a lesson to edit · ET' :
      view === 'month' ? 'Select a date for Day view' :
      coarse.matches ? 'Tap a time to book · Hold and drag a lesson to move it' : 'Select a time to book · Drag a lesson to move it · ET';
    $('sched-scope').textContent = !state.model.calendars.length ? 'Booking is unavailable. Check the dashboard Apps Script calendar connection.' :
      `Dashboard lessons only · Today through ${fmtDay(parseDate(lastDay()),true)} · Check Google for other events.`;
    if (demo) $('sched-scope').textContent = 'Demo only · Changes won’t reach the team calendars.';
    const id = view + from + filter + small.matches;
    const scroll = id === lastGrid ? grid.scrollTop : 0;
    lastGrid = id;
    const strip = view === 'day' ? `<div class="sched-strip">${week.map(d =>
      `<button data-date="${dayKey(d)}" aria-pressed="${dayKey(d) === key}"><span>${shortDay(d)}</span><b>${d.getDate()}</b></button>`).join('')}</div>` : '';
    grid.innerHTML = strip + (isList ? agenda(dates,shown) : view === 'month' ? monthGrid(dates,shown) : timeline(dates,shown));
    grid.scrollTop = scroll;
    updateNow();
    if (!tick) tick = setInterval(updateNow, 60000);
    renderAside();
  }
  function navigate(d, mode = view) {
    cursor = d;
    view = mode;
    $('sched-msg').hidden = true;
    render();
  }
  function shift(n) {
    if (view === 'month') {
      const y = cursor.getFullYear(), m = cursor.getMonth() + n;
      navigate(new Date(y,m,Math.min(cursor.getDate(),new Date(y,m+1,0).getDate())));
    } else navigate(addDays(cursor,n * (view === 'day' ? 1 : 7)));
  }
  function notice(text, error = false) {
    const el = $('sched-msg');
    el.textContent = text;
    el.hidden = false;
    el.classList.toggle('warn', error);
  }

  // Quick add: a lesson for someone with no client profile. It lives on the calendar under
  // its own id; the phone, spot and status go in that id's Dashboard Notes row.
  let quickId = '';
  const isQuick = id => String(id || '').startsWith('quick-');
  function quickClient(id, name, phone) {
    const teamNotes = String(state.data.team?.[id]?.notes || '');
    return { id, name, teamNotes, quick: true, email: '', type: '', jetski: false, gift: { total: 0, used: 0 },
      phone: phone ?? (/Phone: (.+)$/m.exec(teamNotes)?.[1] || '') };
  }
  function setQuick(on) {
    quickId = on ? 'quick-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7) : '';
    $('sched-quick').hidden = !on;
    field.quickname.disabled = field.quickphone.disabled = !on;
    $('sched-picker').hidden = on || !!editing;
    field.student.disabled = on || !!editing;
    $('sched-add-client').hidden = on || !!editing || !state.model.headers.length;
    $('sched-mode').hidden = !!editing;
    for (const b of $('sched-mode').children) b.setAttribute('aria-pressed', String(!!b.dataset.quick === on));
  }
  function student() {
    if (quickId) return quickClient(quickId, field.quickname.value.trim(), field.quickphone.value.trim());
    if (editing && isQuick(editing.id)) return quickClient(editing.id, editing.student);
    return editing ? state.model.byId[editing.id] : state.model.byId[field.student.value];
  }
  function studentDefaults(l, preserveTime) {
    if (!l) return;
    const cal = state.model.calendars.find(n => instKey(n) === instKey(l.instructor || ''));
    if (cal && !field.instructor.value) field.instructor.value = cal;
    const t = lessonTime(l.date, l.time);
    if (!preserveTime && t.mins < 1439) field.time.value = hhmm(t.mins);
    const length = l.type.match(/(\d+(?:\.\d+)?)\s*(?:hrs?|hours?)\b/i);
    if (length && [...field.minutes.options].some(o => +o.value === 60 * +length[1])) field.minutes.value = String(60 * +length[1]);
  }
  function studentOptions(d, id) {
    const available = new Set(candidates(parseDate(d)).map(x => x.lesson.id));
    const clients = state.model.lessons.filter(open).sort((a,b) => a.name.localeCompare(b.name));
    const choices = (group, label) => !group.length ? '' : `<optgroup label="${label}">${group.map(c => option(c.id, [c.name,c.client === 'Travel' && 'Travel',c.phone || c.email].filter(Boolean).join(' · '))).join('')}</optgroup>`;
    field.student.innerHTML = option('','Choose a student') + choices(clients.filter(c => available.has(c.id)), 'Available that day') +
      choices(clients.filter(c => !available.has(c.id)), 'Other active students');
    field.student.value = id;
  }
  function showForm({ lesson, event, date, start, instructor } = {}) {
    if (busy || dialog.open || !state.model) return;
    if (state.loading) return notice('Wait for Refresh to finish, then try again.');
    editing = event || null;
    setQuick(false);
    const l = event ? student() : lesson;
    const d = date || event?.key || (inWindow(selected()) ? selected() : eastern().date);
    studentOptions(d, l?.id || '');
    field.quickname.value = field.quickphone.value = '';
    field.date.min = eastern().date;
    field.date.max = lastDay();
    field.date.value = d;
    field.time.value = start || event?.start.slice(11,16) || '09:00';
    field.time.dataset.explicit = start ? 'yes' : '';
    field.instructor.innerHTML = option('', 'Choose instructor') + state.model.calendars.map(n => option(n)).join('');
    field.instructor.value = instructor || event?.instructor || filter || (state.model.calendars.length === 1 ? state.model.calendars[0] : '');
    const durations = [...new Set([60,90,120,150,180,210,240, ...(event ? [+event.minutes] : [])])].sort((a,b)=>a-b);
    field.minutes.innerHTML = durations.map(n => option(n,lengthLabel(n))).join('');
    field.minutes.value = String(event?.minutes || 120);
    field.status.value = event?.hold ? 'Wind hold' : 'Scheduled';
    field.spot.innerHTML = option('', 'Decide later') + spotOptions +
      (oldSpots[event?.spot] ? option(event.spot, event.spot + ' (old spot)') : '');
    field.spot.value = event?.spot || '';
    field.spot.disabled = field.status.disabled = !!event && !l;
    field.by.value = getName();
    if (!event) studentDefaults(l, !!start);
    $('sched-form-title').textContent = event ? 'Edit lesson' : 'New lesson';
    $('sched-remove').hidden = !event;
    $('sched-error').textContent = '';
    $('sched-save').textContent = event ? 'Save changes' : 'Book lesson';
    review();
    dialog.showModal();
    dialog.scrollTop = 0;
    (l || event ? field.date : field.student).focus({preventScroll:true});
  }
  function book(l) {
    const preferred = parseDate(l.date);
    showForm({ lesson:l, date:preferred && inWindow(dayKey(preferred)) ? dayKey(preferred) : undefined });
  }
  function draft() {
    return {
      date: field.date.value, start: field.time.value, minutes: +field.minutes.value,
      instructor: field.instructor.value, spot: field.spot.value, hold: field.status.value === 'Wind hold',
      by: field.by.value.trim(), id: editing?.id || quickId || field.student.value
    };
  }
  function conflicts(p, events, self = editing) {
    if (!p.date || !p.start || !p.instructor) return [];
    const start = mins(p.start);
    return events.filter(e => e.event !== self?.event && e.start.startsWith(p.date) &&
      mins(e.start.slice(11)) < start + p.minutes && mins(e.start.slice(11)) + +e.minutes > start);
  }
  function problem(p, events, self = editing) {
    if (!p.date || !p.start) return '';
    if (!inWindow(p.date)) return 'Choose today or one of the next 119 days.';
    if (mins(p.start) + p.minutes > 1440) return 'Choose a time and length that fit in the same day.';
    const clash = conflicts(p,events,self).find(e => e.instructor === p.instructor || e.id === p.id);
    if (clash) return `Overlap with ${clash.student || 'another lesson'} and ${clash.instructor} at ${time(mins(clash.start.slice(11)))}. Choose another slot.`;
    return '';
  }
  function review() {
    const p = draft(), l = student(), events = state.model.events;
    const studentName = editing?.student || l?.name;
    const sub = l?.quick ? 'No client profile' : l ? [l.client === 'Travel' && 'Travel client', l.type, l.availText, lessonTime(l.date,l.time).label].filter(Boolean).join(' · ') : '';
    const links = l ? [l.phone && phoneLink(l.phone), l.email && mailLink(l.email)].filter(Boolean).join(' · ') : '';
    $('sched-student').innerHTML = studentName ? `<b>${esc(studentName)}</b> ${l ? jetskiPill(l) + giftPill(l) : ''}
      <div>${esc(sub)}</div><div>${links}</div>` : '';
    const warning = problem(p, events);
    const hints = [];
    const h = Math.floor(mins(p.start)/60), w = forecast[p.date]?.[h];
    if (p.start) hints.push(`Ends at ${time(mins(p.start) + p.minutes)} ET`);
    if (w && p.spot && spotPoint(p.spot) === spots[windSite()]) hints.push(`${demo ? 'Sample' : 'Forecast'} at ${time(h*60)} · ${w.speed} kt ${compass(w.dir)}`);
    const alerts = [];
    if (l?.jetski && conflicts(p,events).some(e => state.model.byId[e.id]?.jetski)) alerts.push('Another lesson needs a jet ski at this time.');
    if (quickId && l.name && state.model.lessons.some(c => !c.removed && c.name.trim().toLowerCase() === l.name.toLowerCase())) alerts.push('A client with this name already has a profile. Use Existing client to link the lesson to it.');
    if (p.hold) alerts.push('A wind hold reserves this time on the instructor’s calendar.');
    if (p.date === eastern().date && mins(p.start) < eastern().minute && !editing) alerts.push('This time has already passed today.');
    $('sched-check').innerHTML = `<strong>${esc(hints.join(' · '))}</strong>${alerts.map(t => `<div>${esc(t)}</div>`).join('')}
      ${warning ? `<div class="sched-conflict">${esc(warning)}</div>` : ''}
      <small>Checks dashboard lessons only. Spot and status are shared in team notes.</small>`;
    $('sched-save').disabled = !!warning;
  }
  function pending(value, msg = '') {
    busy = value;
    form.querySelector('fieldset').disabled = value;
    form.querySelectorAll('button').forEach(b => { b.disabled = value; });
    $('sched-error').textContent = msg;
    form.setAttribute('aria-busy', String(value));
  }
  function saveRecord(l, rec) {
    if (!rec || !l) return;
    l.teamNotes = rec.notes || l.teamNotes;
    rememberTeam(l.id, rec);
  }
  // True when a teammate changed or deleted this lesson since it was drawn here.
  function changedSince(old, fresh) {
    const now = fresh.events.find(e => e.event === old.event), notes = fresh.team?.[old.id]?.notes || '';
    return !now || now.start !== old.start || now.instructor !== old.instructor || +now.minutes !== +old.minutes ||
      plan(now,notes).spot !== old.spot || plan(now,notes).hold !== old.hold;
  }
  // Saves a dragged lesson straight away, with the same checks as the edit form.
  async function moveLesson(old, to, undoing) {
    if (busy || dialog.open || !state.model) return;
    if (state.loading || state.manageBusy || state.saving[old.id]) { render(); return notice('Wait for the current update to finish, then try again.', true); }
    const by = getName().trim(), m = state.model;
    if (!by) { // the form asks for the name
      render();
      showForm({ event:old, date:to.date, start:to.start, instructor:to.instructor });
      $('sched-error').textContent = 'Enter your name once, then save. After that, dragging saves by itself.';
      field.by.focus();
      return;
    }
    const p = { ...to, id:old.id, minutes:+old.minutes }, start = p.date + 'T' + p.start;
    const l = isQuick(old.id) ? quickClient(old.id, old.student) : m.byId[old.id];
    let attempted = false, changed = false, event = null, partial = '';
    undoMove = null;
    busy = true;
    notice(`Moving ${old.student}…`);
    try {
      if (!demo) {
        const fresh = await calendarCall({});
        if (state.model !== m) return;
        if (!Array.isArray(fresh.events)) throw Error('Calendar data unavailable. Refresh the dashboard.');
        const stale = changedSince(old, fresh);
        m.events = state.data.events = fresh.events;
        if (stale) throw Error('Someone else changed this lesson. Press Refresh, then move it again.');
      }
      const warning = problem(p, m.events, old);
      if (warning) throw Error(warning);
      attempted = true;
      const data = { event:old.event, instructor:old.instructor, to:p.instructor, date:p.date, start:p.start, minutes:p.minutes };
      const result = demo ? demoCalendar('move', data) : await calendarCall({ action:'move', by, ...data });
      if (state.model !== m) return;
      if (!Array.isArray(result.events) || !result.moved) throw Error('Could not verify the calendar update.');
      m.events = state.data.events = result.events;
      saveRecord(l, result.record);
      changed = true;
      reloadGoogleCalendar();
      event = m.events.find(e => e.id === old.id && e.instructor === p.instructor && e.start.slice(0,16) === start);
      if (!event) partial = 'The calendar reported a move, but the lesson wasn’t returned. Check Google before moving it again.';
      else if (l && (old.spot || old.hold)) {
        const record = await saveTeam(l, { note:planNote(event, old.spot, old.hold) });
        if (state.model !== m) return;
        saveRecord(l, record);
      }
    } catch (err) {
      if (state.model !== m) return;
      if (!changed) {
        render();
        return notice(`${old.student} wasn’t moved. ${err.message || 'Couldn’t save.'}${attempted ? ' Refresh and check Google before trying again.' : ''}`, true);
      }
      partial = `${old.student} was moved, but the launch spot or status couldn’t be verified. Open the lesson to check it.`;
    } finally {
      busy = false;
    }
    if (view === 'day' || undoing) cursor = parseDate(p.date);
    if (filter && filter !== p.instructor) filter = '';
    render();
    notice(partial || `${undoing ? 'Moved back: ' : ''}${old.student} · ${longDate(parseDate(p.date))} at ${time(mins(p.start))} ET with ${p.instructor}`, !!partial);
    if (event && !partial && !undoing) {
      undoMove = { event:event.event, to:{ date:old.key, start:old.start.slice(11,16), instructor:old.instructor } };
      $('sched-msg').insertAdjacentHTML('beforeend', ' <button type="button" class="sched-undo" data-undo>Undo</button>');
    }
  }
  async function save(remove) {
    if (busy || !state.model) return;
    const p = draft(), l = student(), m = state.model, old = editing;
    const who = old?.student || l?.name || 'Student';
    const fail = msg => { $('sched-error').textContent = msg; };
    if (!p.by) { fail('Enter your name so the team knows who made this change.'); field.by.focus(); return; }
    if (state.saving[p.id] || state.manageBusy) return fail('Wait for the student’s changes to finish saving.');
    if (remove && (!old || !confirm(`Delete ${who}’s lesson on ${old.key} at ${time(old.from)} from ${old.instructor}’s calendar?`))) return;
    if (!remove && (!form.reportValidity() || (!old && !(l?.quick ? l.name : open(l))))) return;
    const start = p.date + 'T' + p.start;
    const moved = old && (start !== old.start.slice(0,16) || p.minutes !== +old.minutes || p.instructor !== old.instructor);
    const details = l && (p.hold !== !!old?.hold || p.spot !== (old?.spot || '') || (moved && (p.spot || p.hold)) || (l.quick && !old && l.phone));
    if (!remove && old && !moved && !details) { dialog.close(); return; }
    const action = remove ? 'unbook' : !old ? 'book' : moved ? 'move' : 'notes';
    syncName(p.by);
    let event = old, changed = false, attempted = false, partial = '';
    pending(true, 'Checking the team schedule…');
    try {
      // Catch changes made in another tab or by a teammate since Refresh.
      if (!demo) {
        const fresh = await calendarCall({});
        if (state.model !== m) return;
        if (!Array.isArray(fresh.events)) throw Error('Calendar data unavailable. Refresh the dashboard.');
        m.events = fresh.events;
        if (old && changedSince(old, fresh)) throw Error('This lesson changed. Close this window and refresh before editing it.');
        if (!old && (fresh.team?.[p.id]?.removed || fresh.team?.[p.id]?.client === 'Complete')) throw Error('This client is no longer active. Refresh the dashboard.');
      }
      const warning = !remove && problem(p,m.events);
      if (warning) throw Error(warning);
      if (action !== 'notes') {
        const data = old ? { event:old.event, instructor:old.instructor } :
          { id:l.id, student:l.name, instructor:p.instructor, phone:l.phone, email:l.email, lesson:l.type };
        if (!remove) Object.assign(data, { date:p.date, start:p.start, minutes:p.minutes });
        if (moved && !remove) data.to = p.instructor;
        pending(true, remove ? 'Deleting lesson…' : 'Saving lesson…');
        attempted = true;
        const result = demo ? demoCalendar(action,data) : await calendarCall({action, by:p.by, ...data});
        if (state.model !== m) return;
        if (!Array.isArray(result.events) || (!old && !result.booked) || (action === 'move' && !result.moved)) {
          throw Error('Could not verify the calendar update.');
        }
        m.events = result.events;
        state.data.events = m.events;
        saveRecord(l,result.record);
        changed = true;
        reloadGoogleCalendar();
        if (!remove) {
          event = m.events.find(e => e.id === p.id && e.instructor === p.instructor && e.start.slice(0,16) === start);
          if (!event) partial = 'The calendar reported a save, but the lesson wasn’t returned. Check Google before booking again.';
        }
      }
      if (event && details && !remove) {
        pending(true,'Saving launch spot and lesson status…');
        const record = await saveTeam(l, {note:(l.quick && !old && l.phone ? `Phone: ${l.phone}\n` : '') + planNote(event,p.spot,p.hold)});
        if (state.model !== m) return;
        saveRecord(l,record);
      }
    } catch (err) {
      if (state.model !== m) return;
      if (changed) {
        partial = 'Lesson saved. Spot or status could not be verified. Refresh and edit this lesson to check the details.';
      } else {
        pending(false);
        render();
        review();
        fail((err.message || 'Couldn’t save.') + (attempted ? ' Refresh and check Google before retrying.' : ''));
        return;
      }
    } finally {
      if (state.model === m && busy) pending(false);
    }
    if (state.model !== m) return;
    dialog.close();
    window.kspApp?.show('calendar');
    cursor = parseDate(remove ? old.key : p.date);
    if (filter && filter !== p.instructor) filter = '';
    renderKeepFocus();
    notice(partial || (remove ? `Deleted ${who}’s lesson.` :
      `${who} · ${longDate(cursor)} at ${time(mins(p.start))} ET with ${p.instructor} · ${p.hold ? 'Wind hold' : 'Scheduled'}${p.spot ? ' · '+p.spot : ''}`), !!partial);
    panel.scrollIntoView({block:'start'});
    const target = [...grid.querySelectorAll('[data-edit]')].find(el => el.dataset.edit === event?.event);
    if (target && !remove) {
      if (target.closest('.sched-track')) grid.scrollTop = Math.max(0, target.offsetTop - 110);
      else grid.scrollTop += target.getBoundingClientRect().top - grid.getBoundingClientRect().top - 70;
    }
    grid.focus({preventScroll:true});
  }

  form.addEventListener('submit', ev => { ev.preventDefault(); save(false); });
  $('sched-remove').onclick = () => save(true);
  dialog.oncancel = ev => { if (busy) ev.preventDefault(); };
  dialog.onclose = () => { editing = null; };
  dialog.querySelectorAll('[data-dismiss]').forEach(b => { b.onclick = () => dialog.close(); });
  $('sched-mode').onclick = e => {
    const b = e.target.closest('button');
    if (!b || busy || !!b.dataset.quick === !!quickId) return;
    setQuick(!!b.dataset.quick);
    review();
    (quickId ? field.quickname : field.student).focus();
  };
  $('sched-add-client').onclick = () => {
    dialog.close();
    if (state.manage !== 'add') openManage('add');
    $('manage').scrollIntoView({block:'center'});
  };
  form.oninput = e => {
    if (e.target === field.time) field.time.dataset.explicit = 'yes';
    if (!editing && e.target === field.date && field.date.value) studentOptions(field.date.value, field.student.value);
    if (e.target === field.student) studentDefaults(student(), !!field.time.dataset.explicit);
    $('sched-error').textContent = '';
    review();
  };
  $('sched-spot').onchange = refreshWind;
  $('sched-jump').onchange = e => { const d = parseDate(e.target.value); if (d) navigate(d); };
  $('sched-jump').onclick = e => {
    try { e.target.showPicker(); } catch { /* native date input */ }
  };
  $('sched-google').onclick = e => {
    const box = $('gcal-panel');
    box.hidden = !box.hidden;
    e.target.setAttribute('aria-expanded', !box.hidden);
    e.target.textContent = box.hidden ? 'View Google calendars' : 'Hide Google calendars';
    if (!box.hidden) showGoogleCalendar();
  };
  function slotTime(slot, y) {
    const rect = slot.getBoundingClientRect();
    return hhmm(+slot.dataset.minute + (y >= rect.top + rect.height / 2 ? 30 : 0));
  }
  panel.addEventListener('click', e => {
    if (!state.model) return;
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    const t = b.dataset;
    if (Date.now() - dragEnded < 400 && t.edit) return; // the click that ends a drag
    if ('retry' in t) return refreshWind();
    if ('undo' in t) {
      const back = undoMove, event = back && entriesAll().find(e => e.event === back.event);
      return event ? moveLesson(event, back.to, true) : notice('That lesson has changed since. Open it to edit the time.', true);
    }
    if (b.id === 'sched-new') {
      const now = eastern();
      const key = inWindow(selected()) ? selected() : now.date;
      if (key !== now.date || now.minute < 9 * 60) return showForm({date:key});
      if (now.minute >= 17 * 60) return showForm({date:dayKey(addDays(today(),1))});
      return showForm({date:key, start:hhmm(Math.ceil((now.minute+1)/30)*30)});
    }
    if (b.id === 'sched-today') return navigate(today());
    if (t.step) return shift(+t.step);
    if (t.view) return navigate(cursor,t.view);
    if ('filter' in t) {
      filter = t.filter;
      navigate(cursor);
      [...$('sched-team').children].find(x => x.dataset.filter === filter)?.focus({preventScroll:true});
    } else if (t.date || t.dayView) {
      navigate(parseDate(t.date || t.dayView), t.dayView || view === 'month' ? 'day' : view);
      if (!e.detail) grid.focus();
    } else if (t.edit) {
      const event = entries().find(item => item.event === t.edit);
      if (event) showForm({event});
    } else if (t.new) showForm({date:t.new});
    else if ('student' in t) {
      const lesson = state.model.lessons.find(l => l.idx === +t.student);
      if (lesson) showForm({lesson, date:selected()});
    } else if ('minute' in t) {
      const track = b.closest('.sched-track');
      showForm({date:track.dataset.day, instructor:track.dataset.coach, start:slotTime(b,e.detail ? e.clientY : -1)});
    }
  });
  grid.onpointermove = ev => {
    if (ev.pointerType !== 'mouse' || !ev.target.matches('.sched-slot:enabled')) return;
    const slot = ev.target;
    const label = '+ ' + short(mins(slotTime(slot,ev.clientY)));
    if (slot.dataset.preview !== label) slot.dataset.preview = label;
  };
  // ---- Drag a lesson to a new time, instructor or day ----
  // Mouse: press and move. Touch: hold briefly first, so a swipe still scrolls the page.
  const STEP = 15, HOLD = 350;
  function dragTarget(x, y) {
    const el = document.elementFromPoint(x, y);
    const box = el && grid.contains(el) && el.closest('.sched-track, .sched-cell, .sched-strip [data-date]');
    return box && canSchedule(box.dataset.day || box.dataset.date) ? box : null;
  }
  function startDrag() {
    const d = drag;
    if (!d || d.on) return;
    d.on = true;
    d.grab = d.y - d.button.getBoundingClientRect().top;
    d.ghost = d.button.cloneNode(true);
    d.ghost.removeAttribute('data-edit');
    d.ghost.setAttribute('aria-hidden', 'true');
    d.ghost.classList.add('is-ghost');
    d.button.classList.add('is-lifted');
    grid.classList.add('is-dragging');
    if (d.touch) navigator.vibrate?.(12);
    const step = () => { if (drag !== d) return; autoScroll(d); placeDrag(d); d.frame = requestAnimationFrame(step); };
    step();
  }
  function autoScroll(d) {
    const g = grid.getBoundingClientRect(), edge = 56;
    const low = Math.min(g.bottom, innerHeight - (document.documentElement.classList.contains('is-app') ? 84 : 0));
    const high = Math.max(g.top, document.documentElement.classList.contains('is-app') ? 64 : 0);
    const by = d.y > low - edge ? 7 : d.y < high + edge ? -7 : 0;
    // Hold still over the date strip, so its days can be dropped on.
    if (!by || !d.moved || dragTarget(d.x, d.y)?.matches('.sched-strip *')) return;
    const was = grid.scrollTop;
    grid.scrollTop += by;
    if (grid.scrollTop === was && d.touch) scrollBy(0, by);
  }
  function placeDrag(d) {
    const e = d.event, box = dragTarget(d.x, d.y);
    grid.querySelector('.is-target')?.classList.remove('is-target');
    d.to = null;
    if (!box) { d.ghost.remove(); return; }
    const to = { date:box.dataset.day || box.dataset.date, start:e.start.slice(11,16), instructor:box.dataset.coach || e.instructor };
    if (box.matches('.sched-track')) {
      const first = +box.querySelector('.sched-slot').dataset.minute;
      const last = first + box.querySelectorAll('.sched-slot').length * 60 - +e.minutes;
      const raw = first + (d.y - d.grab - 1 - box.getBoundingClientRect().top) / PX;
      const from = Math.max(first, Math.min(last, Math.round(raw / STEP) * STEP));
      // Within half a step of where it began, keep the exact original time.
      to.start = hhmm(Math.abs(raw - e.from) < STEP / 2 ? e.from : from);
      d.ghost.style.cssText = `top:${(mins(to.start) - first) * PX + 1}px;height:${Math.max(19, e.minutes * PX - 2)}px;left:2px;width:calc(100% - 4px)`;
      const span = d.ghost.querySelector('b + span');
      if (span) span.textContent = short(mins(to.start)) + '–' + short(mins(to.start) + +e.minutes);
      const who = d.ghost.querySelector('.sched-who');
      if (who) who.textContent = to.instructor;
      if (d.ghost.parentNode !== box) box.append(d.ghost);
    } else {
      d.ghost.remove();
      box.classList.add('is-target');
    }
    d.to = to;
    d.ghost.classList.toggle('is-clash', !!problem({ ...to, id:e.id, minutes:+e.minutes }, state.model.events, e));
  }
  function stopDrag() {
    const d = drag;
    drag = null;
    if (!d) return;
    clearTimeout(d.timer);
    cancelAnimationFrame(d.frame);
    d.ghost?.remove();
    d.button.classList.remove('is-lifted');
    grid.classList.remove('is-dragging');
    grid.querySelector('.is-target')?.classList.remove('is-target');
  }
  grid.addEventListener('pointerdown', ev => {
    if (drag) return stopDrag(); // a second finger cancels
    const b = ev.target.closest('.sched-track [data-edit], .sched-cell [data-edit]');
    if (!b || busy || !state.model || (ev.pointerType === 'mouse' && ev.button)) return;
    const event = entries().find(e => e.event === b.dataset.edit);
    if (!event) return;
    const touch = ev.pointerType !== 'mouse';
    drag = { id:ev.pointerId, event, button:b, touch, x:ev.clientX, y:ev.clientY, x0:ev.clientX, y0:ev.clientY };
    if (touch) drag.timer = setTimeout(startDrag, HOLD);
  });
  document.addEventListener('pointermove', ev => {
    const d = drag;
    if (!d || ev.pointerId !== d.id) return;
    const far = Math.hypot(ev.clientX - d.x0, ev.clientY - d.y0);
    if (!d.on && d.touch) { if (far > 9) stopDrag(); return; }
    if (!d.on && far < 5) return;
    d.x = ev.clientX;
    d.y = ev.clientY;
    if (far >= 5) d.moved = true;
    if (!d.on) { d.y = d.y0; startDrag(); d.y = ev.clientY; }
  });
  document.addEventListener('pointerup', ev => {
    const d = drag;
    if (!d || ev.pointerId !== d.id) return;
    if (!d.on) return stopDrag();
    placeDrag(d);
    const { to, event:e, moved } = d;
    stopDrag();
    dragEnded = Date.now();
    if (!moved || !to || (to.date === e.key && to.start === e.start.slice(11,16) && to.instructor === e.instructor)) return;
    moveLesson(e, to);
  });
  document.addEventListener('pointercancel', ev => { if (drag?.id === ev.pointerId) stopDrag(); });
  document.addEventListener('keydown', ev => { if (ev.key === 'Escape' && drag?.on) { stopDrag(); dragEnded = Date.now(); } });
  // Once a lesson is picked up, the finger moves it instead of the page.
  grid.addEventListener('touchmove', ev => { if (drag?.on) ev.preventDefault(); }, { passive:false });
  grid.addEventListener('contextmenu', ev => { if (drag?.touch) ev.preventDefault(); });
  small.addEventListener('change', () => { if (state.model) render(); });
  function reset() {
    clearInterval(tick);
    tick = null;
    request++;
    weatherFetch?.abort();
    panel.hidden = true;
    dialog.close();
    form.reset();
    pending(false);
    editing = undoMove = null;
    stopDrag();
    for (const el of [grid,field.student,$('sched-student'),$('sched-students'),$('sched-team'),$('sched-msg'),$('gcal')]) el.replaceChildren();
    $('sched-msg').hidden = $('gcal-panel').hidden = true;
    $('sched-google').textContent = 'View Google calendars';
    $('sched-google').setAttribute('aria-expanded', 'false');
    cursor = today();
    filter = lastGrid = '';
  }
  return { render, refreshWind, book, today, reset, cleanNotes, busy: () => busy };
}
