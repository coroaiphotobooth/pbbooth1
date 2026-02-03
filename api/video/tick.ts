
// This endpoint is polled by the App (Global) to process the queue
export const config = {
  maxDuration: 60, 
};

export default async function handler(req: any, res: any) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method !== 'GET') return res.status(405).end();

  const apiKey = process.env.ARK_API_KEY;
  const baseUrl = process.env.ARK_BASE_URL;
  const gasUrl = process.env.APPS_SCRIPT_BASE_URL;
  const defaultModelId = process.env.SEEDANCE_MODEL_ID || 'seedance-1-0-pro-fast-251015';

  if (!apiKey || !baseUrl || !gasUrl) return res.status(500).json({ error: 'Config missing' });

  try {
    const sheetRes = await fetch(`${gasUrl}?action=gallery&t=${Date.now()}`);
    if (!sheetRes.ok) throw new Error(`Failed to fetch Gallery: ${sheetRes.status}`);

    const sheetData = await sheetRes.json();
    const items: any[] = sheetData.items || [];

    const processingTasks = items.filter(i => i.videoStatus === 'processing');
    const queuedTasks = items.filter(i => i.videoStatus === 'queued');
    const activeCount = processingTasks.length + queuedTasks.length;

    const report = { processed: 0, started: 0, rescued: 0, errors: [] as string[] };

    // 1. CHECK PROCESSING TASKS (Cek status yang sedang berjalan)
    for (const task of processingTasks) {
       if (!task.videoTaskId) continue;
       const statusUrl = `${baseUrl.replace(/\/$/, '')}/contents/generations/tasks/${task.videoTaskId}`;
       const sRes = await fetch(statusUrl, { headers: { 'Authorization': `Bearer ${apiKey}` } });
       
       if (sRes.ok) {
           const sData = await sRes.json();
           const resultObj = sData.Result || sData.data || sData;
           const status = (resultObj.status || 'processing').toLowerCase();
           
           if (status === 'succeeded' || status === 'success') {
               let videoUrl = resultObj.content?.video_url || resultObj.output?.video_url || resultObj.video_url;
               if (videoUrl) {
                   // [CRITICAL FIX] ATOMIC LOCK: Try to set status to 'uploading' ONLY if it is currently 'processing'
                   // This prevents race conditions where multiple ticks pick up the same task.
                   console.log(`[TICK] Attempting lock for ${task.id}...`);
                   
                   const lockRes = await fetch(gasUrl, {
                       method: 'POST',
                       headers: { "Content-Type": "text/plain" },
                       body: JSON.stringify({ 
                           action: 'updateVideoStatus', 
                           photoId: task.id, 
                           status: 'uploading', // Intermediate Lock State
                           providerUrl: videoUrl,
                           requireStatus: 'processing' // Optimistic Locking Requirement
                       })
                   });

                   const lockJson = await lockRes.json();

                   if (lockJson.ok) {
                       console.log(`[TICK] Lock acquired for ${task.id}. Triggering Finalize.`);
                       
                       // Trigger background upload to Drive ONLY if we acquired the lock
                       fetch(gasUrl, {
                           method: 'POST',
                           headers: { "Content-Type": "text/plain" }, 
                           body: JSON.stringify({ 
                               action: 'finalizeVideoUpload', 
                               photoId: task.id, 
                               videoUrl: videoUrl, 
                               sessionFolderId: task.sessionFolderId 
                           })
                       }).catch(e => console.error(`[TICK] Finalize trigger failed for ${task.id}`, e));
                       
                       report.processed++;
                   } else {
                       console.warn(`[TICK] Race condition detected for ${task.id}. Skipping duplicate upload.`);
                   }
               }
           } else if (status === 'failed' || status === 'error') {
               await fetch(gasUrl, {
                   method: 'POST',
                   headers: { "Content-Type": "text/plain" },
                   body: JSON.stringify({ action: 'updateVideoStatus', photoId: task.id, status: 'failed' })
               });
           }
       }
    }

    // 2. START QUEUED TASKS (Mulai render untuk antrian baru)
    const MAX_CONCURRENT = 3;
    const availableSlots = MAX_CONCURRENT - processingTasks.length;

    if (availableSlots > 0 && queuedTasks.length > 0) {
        for (const task of queuedTasks.slice(0, availableSlots)) {
             // PATCH: NATIVE RESOLUTION HANDLING
             let finalRes = task.videoResolution || '480p'; 
             if (finalRes !== '720p' && finalRes !== '480p') finalRes = '480p';
             
             const payload = {
                model: task.videoModel || defaultModelId,
                content: [
                    { type: "text", text: task.videoPrompt || "Cinematic movement" },
                    { type: "image_url", image_url: { url: `https://drive.google.com/uc?export=download&id=${task.id}` } }
                ],
                parameters: { duration: 5, resolution: finalRes, audio: false }
             };

             const startRes = await fetch(`${baseUrl.replace(/\/$/, '')}/contents/generations/tasks`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
                body: JSON.stringify(payload)
             });
             
             if (startRes.ok) {
                 const startData = await startRes.json();
                 const taskId = startData.id || startData.Result?.id;
                 if (taskId) {
                     await fetch(gasUrl, {
                         method: 'POST',
                         headers: { "Content-Type": "text/plain" },
                         body: JSON.stringify({ action: 'updateVideoStatus', photoId: task.id, status: 'processing', taskId: taskId })
                     });
                     report.started++;
                 }
             }
        }
    }

    return res.status(200).json({ ok: true, report, activeCount });
  } catch (e: any) {
    return res.status(500).json({ error: e.message });
  }
}
