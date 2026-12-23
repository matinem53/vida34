/**
 * مدیریت صف‌ها و Worker Poolهای مستقل برای ایزوله‌سازی پردازش‌ها
 */
class TaskQueue {
    constructor(name, { concurrency = 2, maxQueueSize = 500, timeoutMs = 0 } = {}) {
        this.name = name;
        this.concurrency = Math.max(1, concurrency);
        this.maxQueueSize = maxQueueSize;
        this.timeoutMs = timeoutMs;
        this.active = 0;
        this.queue = [];
        this.freeWorkerIds = Array.from({ length: this.concurrency }, (_, i) => i);
    }

    enqueue(fn) {
        if (this.queue.length >= this.maxQueueSize) {
            return {
                position: this.queue.length + 1,
                promise: Promise.reject(new Error(`[Queue:${this.name}] صف پر است.`))
            };
        }

        const position = (this.active >= this.concurrency) ? (this.queue.length + 1) : 0;

        let resolveFn, rejectFn;
        const promise = new Promise((resolve, reject) => {
            resolveFn = resolve;
            rejectFn = reject;
        });

        this.queue.push({ fn, resolve: resolveFn, reject: rejectFn });
        this._drain();

        return { position, promise };
    }

    _drain() {
        while (this.active < this.concurrency && this.queue.length > 0) {
            const job = this.queue.shift();
            const workerId = this.freeWorkerIds.length > 0 ? this.freeWorkerIds.shift() : 0;
            this.active++;

            let timer = null;
            let settled = false;

            const finish = (isSuccess, value) => {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                this.active--;
                this.freeWorkerIds.push(workerId);
                if (isSuccess) job.resolve(value);
                else job.reject(value);
                this._drain();
            };

            if (this.timeoutMs > 0) {
                timer = setTimeout(() => {
                    finish(false, new Error(`[Queue:${this.name}] Timeout after ${this.timeoutMs}ms`));
                }, this.timeoutMs);
            }

            Promise.resolve()
                .then(() => job.fn(workerId))
                .then((res) => finish(true, res))
                .catch((err) => finish(false, err));
        }
    }

    getStats() {
        return {
            name: this.name,
            active: this.active,
            pending: this.queue.length,
            concurrency: this.concurrency
        };
    }
}

module.exports = {
    TaskQueue,
    interactiveQueue: new TaskQueue('interactive', { concurrency: 8, maxQueueSize: 500, timeoutMs: 30000 }),
    playwrightAnalysisQueue: new TaskQueue('playwright_analysis', { concurrency: 2, maxQueueSize: 200, timeoutMs: 120000 }),
    fastAnalysisQueue: new TaskQueue('fast_analysis', { concurrency: 4, maxQueueSize: 200, timeoutMs: 60000 }),
    downloadQueue: new TaskQueue('download', { concurrency: 3, maxQueueSize: 150, timeoutMs: 20 * 60 * 1000 }),
    broadcastQueue: new TaskQueue('broadcast', { concurrency: 1, maxQueueSize: 10 })
};
