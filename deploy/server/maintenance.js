// Docker 使用本地计时器，按 MAINTENANCE_CRON 执行维护任务。

const CRON_FIELD_RANGES = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 6],
];

function parseCronField(value, min, max) {
    const values = new Set();
    let wildcard = false;

    for (const part of value.split(',')) {
        const [range, stepText] = part.split('/');
        if (!range || (stepText !== undefined && !/^\d+$/.test(stepText))) {
            throw new Error(`Invalid cron field: ${value}`);
        }

        const step = stepText === undefined ? 1 : Number(stepText);
        if (step < 1) {
            throw new Error(`Invalid cron step: ${value}`);
        }

        let start;
        let end;
        if (range === '*') {
            wildcard = true;
            start = min;
            end = max;
        } else if (/^\d+-\d+$/.test(range)) {
            [start, end] = range.split('-').map(Number);
        } else if (/^\d+$/.test(range)) {
            start = Number(range);
            end = start;
        } else {
            throw new Error(`Invalid cron field: ${value}`);
        }

        if (start < min || end > max || start > end) {
            throw new Error(`Cron value out of range: ${value}`);
        }
        for (let current = start; current <= end; current += step) {
            values.add(current);
        }
    }

    return { values, wildcard };
}

export function parseCronExpression(expression) {
    const normalized = String(expression ?? '').trim().replace(/\s+/g, ' ');
    if (!normalized || normalized.toLowerCase() === 'off') {
        return null;
    }

    const parts = normalized.split(' ');
    if (parts.length !== 5) {
        throw new Error('MAINTENANCE_CRON must be a 5-field cron expression');
    }

    return parts.map((part, index) => parseCronField(part, ...CRON_FIELD_RANGES[index]));
}

function matchesCron(date, fields) {
    const values = [
        date.getUTCMinutes(),
        date.getUTCHours(),
        date.getUTCDate(),
        date.getUTCMonth() + 1,
        date.getUTCDay(),
    ];
    const [minute, hour, dayOfMonth, month, dayOfWeek] = fields;
    if (!minute.values.has(values[0]) || !hour.values.has(values[1]) || !month.values.has(values[3])) {
        return false;
    }

    const dayOfMonthMatches = dayOfMonth.values.has(values[2]);
    const dayOfWeekMatches = dayOfWeek.values.has(values[4]);
    if (!dayOfMonth.wildcard && !dayOfWeek.wildcard) {
        return dayOfMonthMatches || dayOfWeekMatches;
    }
    return dayOfMonthMatches && dayOfWeekMatches;
}

export function getNextCronDelayMs(expression, now = new Date()) {
    const fields = parseCronExpression(expression);
    if (!fields) {
        return null;
    }

    const candidate = new Date(now);
    candidate.setUTCSeconds(0, 0);
    candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);
    const maxMinutes = 366 * 24 * 60;
    for (let index = 0; index < maxMinutes; index += 1) {
        if (matchesCron(candidate, fields)) {
            return Math.max(0, candidate.getTime() - now.getTime());
        }
        candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);
    }
    throw new Error('MAINTENANCE_CRON has no scheduled time in the next year');
}

export function startMaintenanceTimer({ runMaintenanceJob, createEnv, cronExpression, schedule = setTimeout, now = () => new Date() }) {
    try {
        if (!parseCronExpression(cronExpression)) {
            return null;
        }
    } catch (error) {
        console.error(`Invalid MAINTENANCE_CRON: ${error.message}`);
        return null;
    }

    let running = false;
    async function runOnce() {
        if (running) return;
        running = true;
        try {
            const { expiry } = await runMaintenanceJob(createEnv(), 'node', { limit: 100 });
            if (expiry.deleted > 0 || expiry.failed > 0) {
                console.log(`Expired files cleanup: ${JSON.stringify(expiry)}`);
            }
        } catch (error) {
            console.error('Scheduled maintenance failed:', error);
        } finally {
            running = false;
        }
    }

    function scheduleNext() {
        const delay = getNextCronDelayMs(cronExpression, now());
        const timer = schedule(async () => {
            await runOnce();
            scheduleNext();
        }, delay);
        timer?.unref?.();
    }

    scheduleNext();
    return runOnce;
}
