
import { assertVideoModel, sanitizeLog } from '../../lib/guards.js';
import { startArkVideoTask } from '../../lib/ark.js';

export const config = {
  maxDuration: 30, // Just needs to start task
};

export default async function handler(req: any, res: any) {
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const { prompt, imageBase64, driveFileId, sessionFolderId, model, resolution } = req.body;

    // 1. DEFAULT MODEL & GUARD
    const selectedModel = model || process.env.VIDEO_MODEL || 'seedance-1-0-pro-fast-251015';

    // GUARD: Ensure strict Video Model prefix
    try {
      assertVideoModel(selectedModel);
    } catch (e: any) {
      return res.status(400).json({ error: e.message });
    }

    // PATCH: STRICT RESOLUTION VALIDATION
    // Default to '480p' if undefined.
    let videoResolution = resolution || '480p';
    
    if (videoResolution !== '480p' && videoResolution !== '720p') {
        console.warn(`[API Video] Invalid resolution ${videoResolution}, defaulting to 480p`);
        videoResolution = '480p';
    }

    console.log(`[API Video] Starting task with model: ${selectedModel} | Resolution: ${videoResolution}`);

    // 2. RESOLVE INPUT IMAGE
    let inputImageUrl = "";
    
    if (driveFileId) {
       inputImageUrl = `https://drive.google.com/uc?export=download&id=${driveFileId}`;
    } else if (imageBase64) {
       inputImageUrl = imageBase64; 
    }

    if (!inputImageUrl) {
        return res.status(400).json({ error: "No input image provided (driveFileId required)" });
    }

    // 3. START TASK
    // Passed resolution directly (no mapping)
    const taskId = await startArkVideoTask({
        model: selectedModel,
        prompt: prompt || "Cinematic movement",
        image_url: inputImageUrl,
        resolution: videoResolution
    });

    console.log(`[API Video] Task Started: ${taskId}`);

    // 4. REGISTER TO GOOGLE SHEET (QUEUE)
    const gasUrl = process.env.APPS_SCRIPT_BASE_URL;
    if (gasUrl && driveFileId) {
        fetch(gasUrl, {
            method: 'POST',
            body: JSON.stringify({
                action: 'updateVideoStatus',
                photoId: driveFileId,
                status: 'processing',
                taskId: taskId,
                videoModel: selectedModel,
                videoResolution: videoResolution // Persist actual resolution
            })
        }).catch(e => console.error("Failed to update GAS", e));
    }

    return res.status(200).json({ 
        ok: true, 
        taskId, 
        status: 'processing',
        message: 'Video generation started',
        resolution: videoResolution
    });

  } catch (error: any) {
    console.error("[API Video] Error:", error.message);
    const status = error.message.includes('Upstream') ? 502 : 500;
    return res.status(status).json({ error: error.message });
  }
}
