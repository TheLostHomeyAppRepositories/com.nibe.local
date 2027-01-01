// The hourly house fit in a thread of its own, so its memory leaves with the thread.
//
// Why: Homey stops an app whose whole process stays above ~150 MB for about 50 s, and it counts
// the process, not the JavaScript heap. One fit on the app's own thread grows V8's young
// generation from 1 to 32 MB (measured on Node 22, Linux), and V8 hands that back only after
// ~20 s of quiet, which an app that polls the pump every few seconds never has. 7 crashes on
// 11–12 Dec, each at Homey's 149–150 MB with the heap flat at 25–30 MB. In a worker capped at a
// small young generation the same fits kept the process at ~69 MB instead of ~110 MB, and the
// worker's heap is released when it exits.
//
// If the worker can't start or fails, the fit runs on the app's thread as before: the result is
// the same either way (same code, same inputs), only where the memory goes differs.
import fs from 'fs';
import path from 'path';
import {Worker, isMainThread, parentPort, workerData} from 'worker_threads';
import {slotHour} from './daily-profile';
import {History} from './history';
import {HouseAnswers, HouseFit, fitHistory} from './house';

interface FitJob {
    history: Uint8Array;
    answers: HouseAnswers;
    timeZone: string;
}

/** Young generation for the worker, MB: small, so the fit never grows it (V8's default grows to
 *  16 MB per semi-space). 4 MB made the fit ~3× slower in the lab (0.5 s), off the app's thread. */
const YOUNG_MB = 4;
/** Old generation cap, MB: the fit's live data is ~15 MB; a runaway stops at this instead of
 *  taking the app with it (the fit then runs on the app's thread and says why). */
const OLD_MB = 96;
/** A worker that neither answers nor exits within this is stopped and the fit runs here, so a hung
 *  thread can never stall the hourly loop that also saves the history (the fit takes 1–3 s). */
const TIMEOUT_MS = 2 * 60 * 1000;

function runJob(job: FitJob): HouseFit {
    const history = History.deserialize(Buffer.from(job.history));
    if (!history) throw new Error('history did not deserialize');
    return fitHistory(history, job.answers, slotHour(job.timeZone));
}

if (!isMainThread && workerData?.fitJob) {
    parentPort!.postMessage(runJob(workerData.fitJob as FitJob));
}

export interface FitOutcome {
    fit: HouseFit;
    /** Why the fit ran on the app's thread instead of a worker, when it did. */
    fallback?: string;
}

function inWorker(job: FitJob, file: string): Promise<HouseFit> {
    return new Promise((resolve, reject) => {
        const worker = new Worker(file, {
            workerData: {fitJob: job},
            resourceLimits: {maxYoungGenerationSizeMb: YOUNG_MB, maxOldGenerationSizeMb: OLD_MB},
        });
        let done = false;
        const timer = setTimeout(() => {
            if (done) return;
            done = true;
            worker.terminate().catch(() => undefined);
            reject(new Error(`worker gave no fit in ${TIMEOUT_MS / 1000} s`));
        }, TIMEOUT_MS);
        const finish = (fn: () => void) => { if (done) return; done = true; clearTimeout(timer); fn(); };
        worker.once('message', (fit: HouseFit) => finish(() => resolve(fit)));
        worker.once('error', (error) => finish(() => reject(error)));
        worker.once('exit', (code) => finish(() => reject(new Error(`worker exited with code ${code}`))));
    });
}

/** Fit the house over the whole history, in a worker when one can run. */
export async function fitHouseOffThread(history: History, answers: HouseAnswers, timeZone: string): Promise<FitOutcome> {
    const job: FitJob = {history: history.serialize(), answers, timeZone};
    // Compiled, this module sits beside itself as .js; under tsx (tests, dev scripts) there is no
    // .js to start a worker from, so the fit runs here.
    const file = path.join(__dirname, 'fit-worker.js');
    if (!fs.existsSync(file)) return {fit: runJob(job), fallback: 'no compiled worker file'};
    try {
        return {fit: await inWorker(job, file)};
    } catch (error: any) {
        return {fit: runJob(job), fallback: error?.message ?? String(error)};
    }
}
