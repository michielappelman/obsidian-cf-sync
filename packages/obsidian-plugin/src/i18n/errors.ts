import { enErrors as enSyncErrors, jaErrors as jaSyncErrors } from "@cf-sync/sync-core/i18n/errors";

export const enErrors = {
	serverOrigin: "Enter an HTTPS server URL without a path.",
	websocketDisconnected: enSyncErrors.websocketDisconnected,
	websocketTimeout: enSyncErrors.websocketTimeout,
	websocketRejected: "The sync message was rejected: {{reason}}",
	invalidConnectionUrl: "The connection URL is invalid.",
	websocketFailed: "Could not connect to the WebSocket.",
	websocketClosed: "The WebSocket connection was closed.",
	storageFailed: "Could not access sync data.",
	storageAborted: "Saving sync data was interrupted.",
	fileMissing: "File not found: {{path}}",
	folderCollision: "A folder and file conflict at: {{path}}",
	notFile: "Not a file: {{path}}",
} as const;

export const jaErrors = {
	serverOrigin: "サーバーはパスを含まない HTTPS URL を指定してください",
	websocketDisconnected: jaSyncErrors.websocketDisconnected,
	websocketTimeout: jaSyncErrors.websocketTimeout,
	websocketRejected: "同期メッセージが拒否されました: {{reason}}",
	invalidConnectionUrl: "接続 URL が無効です",
	websocketFailed: "WebSocket に接続できません",
	websocketClosed: "WebSocket が閉じられました",
	storageFailed: "同期データにアクセスできません",
	storageAborted: "同期データの保存が中断しました",
	fileMissing: "ファイルが見つかりません: {{path}}",
	folderCollision: "フォルダーとファイルが衝突しています: {{path}}",
	notFile: "ファイルではありません: {{path}}",
} as const satisfies Record<keyof typeof enErrors, string>;
