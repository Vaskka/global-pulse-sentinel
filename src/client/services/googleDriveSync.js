import { clearAccessToken, fetchWorkspaceApi, getAccessToken } from './googleAuth.js';
import { api } from './api.js';

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const ROOT_ARCHIVE_FOLDER = 'GlobalPulse-Archive';

function escapeDriveQueryValue(value) {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'");
}

export function base64ToUint8Array(base64) {
  const cleaned = String(base64 || '').replace(/\s+/g, '');
  const binary = window.atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function parseArchivePathParts(dateKey) {
  const match = String(dateKey || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    throw new Error(`无效的归档日期格式：${dateKey}`);
  }
  const [, year, month] = match;
  return {
    year,
    month,
    folderPath: `${ROOT_ARCHIVE_FOLDER}/${year}/${month}/`,
  };
}

async function findFolderByName(name, parentId = '') {
  const clauses = [
    `mimeType = '${FOLDER_MIME}'`,
    `name = '${escapeDriveQueryValue(name)}'`,
    'trashed = false',
  ];
  if (parentId) {
    clauses.push(`'${escapeDriveQueryValue(parentId)}' in parents`);
  }
  const q = encodeURIComponent(clauses.join(' and '));
  const data = await fetchWorkspaceApi(
    `${DRIVE_API_BASE}/files?q=${q}&spaces=drive&fields=files(id,name,webViewLink)&pageSize=5`
  );
  return data?.files?.[0] || null;
}

async function verifyFolderAccessible(folderId) {
  if (!folderId) return null;
  try {
    const folder = await fetchWorkspaceApi(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(folderId)}?fields=id,name,mimeType,trashed,webViewLink`
    );
    if (folder && folder.mimeType === FOLDER_MIME && !folder.trashed) {
      return folder;
    }
    return null;
  } catch {
    return null;
  }
}

async function ensureFolder(name, parentId = '') {
  const existing = await findFolderByName(name, parentId);
  if (existing) return existing;

  const metadata = {
    name,
    mimeType: FOLDER_MIME,
  };
  if (parentId) {
    metadata.parents = [parentId];
  }

  return fetchWorkspaceApi(`${DRIVE_API_BASE}/files?fields=id,name,webViewLink`, {
    method: 'POST',
    body: JSON.stringify(metadata),
  });
}

export async function ensureArchiveHierarchy(dateKey, rootFolderIdHint = '') {
  const { year, month, folderPath } = parseArchivePathParts(dateKey);

  let rootFolder = null;
  if (rootFolderIdHint) {
    rootFolder = await verifyFolderAccessible(rootFolderIdHint);
  }
  if (!rootFolder) {
    rootFolder = await ensureFolder(ROOT_ARCHIVE_FOLDER);
  }

  const yearFolder = await ensureFolder(year, rootFolder.id);
  const monthFolder = await ensureFolder(month, yearFolder.id);

  return {
    rootFolder,
    yearFolder,
    monthFolder,
    folderPath,
  };
}

async function findExistingFileInFolder(filename, parentId) {
  const q = encodeURIComponent(
    `name = '${escapeDriveQueryValue(filename)}' and '${escapeDriveQueryValue(parentId)}' in parents and trashed = false`
  );
  const data = await fetchWorkspaceApi(
    `${DRIVE_API_BASE}/files?q=${q}&spaces=drive&fields=files(id,name,webViewLink)&pageSize=5`
  );
  return data?.files?.[0] || null;
}

async function uploadMultipartFile({ filename, mimeType, base64, parentId, accessToken }) {
  const existing = await findExistingFileInFolder(filename, parentId);
  const boundary = `gps_archive_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const effectiveMime = mimeType || 'application/octet-stream';

  const metadata = existing
    ? { name: filename }
    : { name: filename, parents: [parentId] };

  const prefix =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: ${effectiveMime}\r\n\r\n`;

  const suffix = `\r\n--${boundary}--`;
  const binaryBytes = base64ToUint8Array(base64);
  const bodyBlob = new Blob([prefix, binaryBytes, suffix], {
    type: `multipart/related; boundary=${boundary}`,
  });

  const url = existing
    ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(existing.id)}?uploadType=multipart&fields=id,name,webViewLink,size`
    : `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,webViewLink,size`;

  const res = await fetch(url, {
    method: existing ? 'PATCH' : 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body: bodyBlob,
  });

  if (res.status === 401) {
    clearAccessToken();
    throw new Error('401 Unauthorized: Google Drive 授权已失效，请重新授权后再同步。');
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`上传文件 ${filename} 失败（HTTP ${res.status}）：${errText || res.statusText}`);
  }

  return res.json();
}

/**
 * Uploads an already-exported daily cold archive bundle to Google Drive under
 * GlobalPulse-Archive/YYYY/MM/ and acknowledges Drive file IDs & SHA-256 hashes
 * back to POST /api/admin/backups/ack.
 *
 * IMPORTANT: Must ONLY be called inside an explicit user Confirmation modal handler.
 */
export async function syncBundleToGoogleDrive({
  dateKey,
  exportBundle,
  rootFolderIdHint = '',
  onProgress,
}) {
  const files = Array.isArray(exportBundle?.files) ? exportBundle.files : [];
  if (files.length === 0) {
    throw new Error(`日期 ${dateKey} 的导出归档包中不包含可上传的文件。`);
  }

  const accessToken = await getAccessToken({ interactive: true });
  const hierarchy = await ensureArchiveHierarchy(dateKey, rootFolderIdHint);

  const uploadedFiles = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const base64Data = file.contentBase64 ?? file.base64 ?? file.data ?? '';
    onProgress?.({
      current: i + 1,
      total: files.length,
      filename: file.filename,
    });

    const uploaded = await uploadMultipartFile({
      filename: file.filename,
      mimeType: file.mimeType,
      base64: base64Data,
      parentId: hierarchy.monthFolder.id,
      accessToken,
    });

    uploadedFiles.push({
      filename: file.filename,
      driveFileId: uploaded.id,
      webViewLink: uploaded.webViewLink || `https://drive.google.com/file/d/${uploaded.id}/view`,
      sha256: file.sha256 || '',
      sizeBytes: Number(file.sizeBytes ?? uploaded.size ?? 0),
      recordCount: Number(file.recordCount ?? 0),
      mimeType: file.mimeType || 'application/octet-stream',
    });
  }

  const manifestFile = uploadedFiles.find((f) => f.filename.endsWith('_manifest.json'));
  const driveFileIds = {};
  const fileHashes = {};
  for (const uf of uploadedFiles) {
    driveFileIds[uf.filename] = uf.driveFileId;
    fileHashes[uf.filename] = uf.sha256;
  }

  const ackPayload = {
    dateKey,
    date: dateKey,
    driveFolderId: hierarchy.monthFolder.id,
    driveFolderUrl:
      hierarchy.monthFolder.webViewLink ||
      `https://drive.google.com/drive/folders/${hierarchy.monthFolder.id}`,
    rootFolderId: hierarchy.rootFolder.id,
    rootFolderUrl:
      hierarchy.rootFolder.webViewLink ||
      `https://drive.google.com/drive/folders/${hierarchy.rootFolder.id}`,
    folderPath: hierarchy.folderPath,
    files: uploadedFiles,
    driveFileIds,
    fileHashes,
    manifestSha256: manifestFile?.sha256 || exportBundle?.manifest?.sha256 || '',
    stats: exportBundle?.stats || {},
    archivedVia: 'browser_gsi',
  };

  const ackResponse = await api.ackBackup(ackPayload);

  return {
    ...ackPayload,
    ackResponse,
  };
}

export function downloadLocalBackupFiles(exportBundle) {
  const files = Array.isArray(exportBundle?.files) ? exportBundle.files : [];
  if (files.length === 0) {
    throw new Error('该日期暂无可下载的归档文件。');
  }

  // Trigger clean local downloads for every file in the lossless archive bundle
  files.forEach((file, index) => {
    const base64Data = file.contentBase64 ?? file.base64 ?? file.data ?? '';
    const bytes = base64ToUint8Array(base64Data);
    const blob = new Blob([bytes], { type: file.mimeType || 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    window.setTimeout(() => {
      const a = document.createElement('a');
      a.href = url;
      a.download = file.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    }, index * 180);
  });

  return files.length;
}
