function readQueryValue(value) {
  return Array.isArray(value) ? value[0] : value;
}

function readTaskId(value) {
  const taskId = Number(readQueryValue(value));
  return Number.isInteger(taskId) && taskId > 0 ? taskId : null;
}

function readJobId(value) {
  return readTaskId(value);
}

function cvatApiBaseUrl() {
  const configuredUrl = process.env.CVAT_BASE_URL;
  if (!configuredUrl) return null;
  const normalized = configuredUrl.trim().replace(/\/+$/, '');
  return normalized.endsWith('/api') ? normalized : `${normalized}/api`;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const apiBaseUrl = cvatApiBaseUrl();
  const token = process.env.CVAT_PAT;
  if (!apiBaseUrl || !token) {
    return res.status(503).json({ error: 'CVAT proxy chưa được cấu hình.' });
  }

  const resource = readQueryValue(req.query.resource);
  const taskId = readTaskId(req.query.taskId);
  const jobId = readJobId(req.query.jobId);
  let upstreamPath;
  let accept = 'application/vnd.cvat+json, application/json';

  if (resource === 'tasks') {
    upstreamPath = '/tasks?page_size=1000';
  } else if (resource === 'task' && taskId) {
    upstreamPath = `/tasks/${taskId}`;
  } else if (resource === 'meta' && taskId) {
    upstreamPath = `/tasks/${taskId}/data/meta`;
  } else if (resource === 'annotations' && taskId) {
    upstreamPath = `/tasks/${taskId}/annotations`;
  } else if (resource === 'jobs' && taskId) {
    upstreamPath = `/jobs?task_id=${taskId}&page_size=1000`;
  } else if (resource === 'labels' && taskId) {
    upstreamPath = `/labels?task_id=${taskId}&page_size=1000`;
  } else if (resource === 'issues' && taskId) {
    const pageNum = readTaskId(req.query.page) ?? 1;
    upstreamPath = `/issues?task_id=${taskId}&page_size=1000${pageNum > 1 ? `&page=${pageNum}` : ''}`;
  } else if (resource === 'jobIssues' && jobId) {
    const pageNum = readTaskId(req.query.page) ?? 1;
    upstreamPath = `/issues?job_id=${jobId}&page_size=1000${pageNum > 1 ? `&page=${pageNum}` : ''}`;
  } else if (resource === 'issueComments') {
    const issueId = readTaskId(req.query.issueId);
    if (!issueId) return res.status(400).json({ error: 'Issue ID không hợp lệ.' });
    const pageNum = readTaskId(req.query.page) ?? 1;
    upstreamPath = `/comments?issue_id=${issueId}&page_size=1000${pageNum > 1 ? `&page=${pageNum}` : ''}`;
  } else if (resource === 'job' && jobId) {
    upstreamPath = `/jobs/${jobId}`;
  } else if (resource === 'jobAnnotations' && jobId) {
    upstreamPath = `/jobs/${jobId}/annotations`;
  } else if (resource === 'events') {
    const params = new URLSearchParams();
    if (taskId) params.set('task_id', String(taskId));
    if (jobId) params.set('job_id', String(jobId));
    const scope = readQueryValue(req.query.scope);
    if (scope) params.set('scope', String(scope));
    const userId = readTaskId(req.query.userId);
    if (userId) params.set('user_id', String(userId));
    const from = readQueryValue(req.query.from);
    if (from) params.set('from', String(from));
    const to = readQueryValue(req.query.to);
    if (to) params.set('to', String(to));
    const pageNum = readTaskId(req.query.page) ?? 1;
    params.set('page_size', '1000');
    if (pageNum > 1) params.set('page', String(pageNum));
    upstreamPath = `/events?${params.toString()}`;
  } else if (resource === 'frame' && taskId) {
    const frameId = readQueryValue(req.query.frameId);
    if (!/^\d+$/.test(frameId ?? '')) return res.status(400).json({ error: 'Frame ID không hợp lệ.' });
    upstreamPath = `/tasks/${taskId}/data?type=frame&number=${encodeURIComponent(frameId)}&quality=original`;
    accept = '*/*';
  } else if (resource === 'jobFrame' && jobId) {
    const frameId = readQueryValue(req.query.frameId);
    if (!/^\d+$/.test(frameId ?? '')) return res.status(400).json({ error: 'Frame ID không hợp lệ.' });
    upstreamPath = `/jobs/${jobId}/data?type=frame&number=${encodeURIComponent(frameId)}&quality=original`;
    accept = '*/*';
  } else {
    return res.status(400).json({ error: 'Yêu cầu CVAT không hợp lệ.' });
  }

  try {
    const upstream = await fetch(`${apiBaseUrl}${upstreamPath}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: accept,
      },
    });

    if (resource === 'frame' || resource === 'jobFrame') {
      res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream');
      return res.status(upstream.status).send(Buffer.from(await upstream.arrayBuffer()));
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.status(upstream.status).send(await upstream.text());
  } catch {
    return res.status(502).json({ error: 'Không thể kết nối tới CVAT server.' });
  }
}
