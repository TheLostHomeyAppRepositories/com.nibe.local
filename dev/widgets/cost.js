function costs(detail, data, period) {
    if (period.empty) return;
    const total = period.rows.reduce((sum, row) => sum + Math.max(0, row.amount), 0);
    const track = element('div', 'track');
    const rows = period.rows.map(item => {
        const part = element('div', item.role);
        part.style.width = (total > 0 ? 100 * Math.max(0, item.amount) / total : 0) + '%';
        track.append(part);
        const row = element('div', 'row'), name = element('span', '', item.name);
        name.prepend(element('i', item.role));
        const change = element('em', item.saved > 0 ? 'good' : '', item.change);
        if (item.change) {
            change.setAttribute('role', 'img');
            change.setAttribute('aria-label', item.changeText);
            counted(change, item.role + ' saved', item.saved);
        }
        row.append(name, change, counted(element('b', '', item.value), item.role, item.amount));
        return row;
    });
    const table = element('div', 'costs');
    table.append(...rows);
    detail.append(track, table);
    if (!period.compared) return;
    // The line itself opens how savings are calculated.
    const under = element(data.help ? 'a' : 'small', 'under', period.compared);
    if (data.help) {
        Object.assign(under, {href:data.help.url, target:'_blank', rel:'noopener', title:data.help.text});
        under.setAttribute('aria-label', period.compared + '. ' + data.help.text);
        under.append(icon('info'));
    }
    detail.append(under);
}
