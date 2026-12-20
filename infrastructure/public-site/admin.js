'use strict';
const byId = (id) => document.getElementById(id);
const form = byId('editor');
const list = byId('items');
const statuses = { new: 'جدید', following: 'در حال پیگیری', closed: 'پایان‌یافته' };
const format = new Intl.DateTimeFormat('fa-IR', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Tehran',
});
let page = 1,
  loaded = false;
function tell(message = '', error = false) {
  byId('notice').textContent = message;
  byId('notice').dataset.error = String(error);
}
async function request(path, data) {
  const res = await fetch(
    '/site/' + path,
    data
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data),
        }
      : {},
  );
  const result = await res.json().catch(() => ({ error: 'پاسخ سرویس معتبر نیست.' }));
  if (!res.ok || result.error) throw new Error(result.error || 'درخواست انجام نشد.');
  return result;
}
function el(tag, text = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}
function render(row) {
  const article = el('article');
  const top = el('div');
  top.className = 'line';
  const phone = el('a', row.phone);
  phone.href = 'tel:' + row.phone;
  phone.dir = 'ltr';
  const select = el('select');
  select.setAttribute('aria-label', 'وضعیت درخواست ' + row.name);
  for (const [key, text] of Object.entries(statuses)) select.add(new Option(text, key));
  select.value = select.dataset.state = row.status;
  select.onchange = async () => {
    select.disabled = true;
    try {
      await request('status', { id: row.id, status: select.value });
      row.status = select.dataset.state = select.value;
      tell('وضعیت درخواست ذخیره شد.');
    } catch (e) {
      select.value = row.status;
      tell(e.message, true);
    } finally {
      select.disabled = false;
    }
  };
  top.append(el('strong', row.name), phone, select);
  article.append(
    top,
    el('small', [row.organization, format.format(row.created * 1000)].filter(Boolean).join(' · ')),
  );
  if (row.message) article.append(el('p', row.message));
  return article;
}
async function refresh(target) {
  const prev = byId('prev'),
    next = byId('next'),
    button = byId('refresh');
  button.disabled = prev.disabled = next.disabled = true;
  tell('در حال دریافت درخواست‌ها…');
  try {
    const { rows, more } = await request('requests?page=' + target);
    list.replaceChildren(...rows.map(render));
    if (!rows.length) list.append(el('p', 'هنوز درخواستی ثبت نشده است.'));
    page = target;
    byId('number').textContent = 'صفحهٔ ' + page.toLocaleString('fa');
    prev.disabled = page <= 1;
    next.disabled = !more;
    tell();
  } catch (e) {
    list.replaceChildren();
    tell(e.message, true);
  } finally {
    button.disabled = false;
  }
}
byId('next').onclick = () => refresh(page + 1);
byId('prev').onclick = () => refresh(page - 1);
byId('refresh').onclick = () => refresh(1);
function tab(edit) {
  tell();
  form.hidden = !edit;
  byId('contacts').hidden = edit;
  byId('edit').setAttribute('aria-pressed', edit);
  byId('inbox').setAttribute('aria-pressed', !edit);
}
byId('inbox').onclick = () => {
  tab(false);
  refresh(1);
};
byId('edit').onclick = async () => {
  tab(true);
  if (loaded) return;
  try {
    const data = await request('content');
    for (const key of ['headline', 'description', 'about'])
      form.elements.namedItem(key).value = data[key];
    loaded = true;
    form.querySelector('fieldset').disabled = false;
  } catch (e) {
    tell(e.message, true);
  }
};
form.onsubmit = async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(form));
  form.querySelector('fieldset').disabled = true;
  try {
    await request('content', data);
    tell('تغییرات منتشر شد.');
  } catch (error) {
    tell(error.message, true);
  } finally {
    form.querySelector('fieldset').disabled = false;
    byId('notice').scrollIntoView({ block: 'center' });
  }
};
refresh(1);
