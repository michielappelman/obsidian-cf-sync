# 通信と永続化

通信データの正本は[`packages/protocol/src`](../packages/protocol/src)のValibotスキーマとする。Worker・プラグインの双方で入力を検証する。

## 認証と接続

Accessは`/api/*`を保護し、同期を許可する利用者をポリシーで制限する。WorkerはJWTの署名・issuer・audience・有効期限・`sub`を検証し、emailは照合しない。Account DOが端末とVaultの登録を管理し、Vault DOが同期状態を管理する。Workerは端末とVaultの登録を確認してから、Vault IDを名前としてVault DOを取得し、検証済みの端末IDをRPCメソッドへ渡す。Vault DOは自身の名前でVaultを特定し、端末の登録を確認しない。

`/oauth/callback`は公開HTTPS中間ページで、認可コードとstateを`code#state`形式のログインコードとして表示する。利用者がCLIへ貼り付け、CLIはstateを照合してからPKCE verifierでコードを交換する。OAuthエラーのときはログインコードを表示しない。外部ブラウザとクライアントでCookieを共有する前提は置かない。プラグインはデバイス認可（RFC 8628）を使い、承認されるまでトークンエンドポイントへ問い合わせる。アプリが非表示の間は問い合わせない。

`/ws`はAccessの通常ログインを通さず、WorkerとDOが接続券を検証する。接続券は端末・Vaultに紐づき、30秒間有効で一度だけ使える。接続後の時間制限は設けず、Accessの認証期限だけでは既存接続を切断しない。端末の削除時は既存接続を閉じ、未使用の接続券を破棄する。HTTP操作と再接続には認証が必要である。

接続中は既存ノートの本文編集をWebSocketの`operation`で送り、DOへの永続保存後に`operation-result`で受理を通知する。新規作成・移動・削除・添付の操作はHTTPで送る。本文の編集差分は`text`通知で他端末へ届け、それ以外の変更は`changed`通知を受けた端末がメタデータと本文を取得する。添付データをWebSocketには流さない。

無操作時の定期同期・heartbeat・強制再接続は行わない。接続中はローカル編集と変更通知を契機に送受信する。接続は起動・アプリ復帰・オンライン復帰・手動同期で作り直し、WebSocketを開いてからsnapshotを取得して、その間の通知も処理する。通信失敗や切断を検知したときだけ、間隔を延ばしながら再接続する。再接続を待つ間のローカル編集は未送信操作として保持し、再接続を早めない。

回線断を検知できず接続中に見える場合は、操作・復帰・手動同期までリモート変更の反映が遅れることがある。復帰時は接続を作り直し、ローカルの再走査とsnapshot照合で変更を回収する。

## WorkerとDOの内部通信

公開APIはHonoで認証・入力検証・HTTP応答を扱い、Account DOとVault DOの型付きRPCメソッドを呼ぶ。端末削除のDO間通知もRPCを使う。WebSocketのUpgradeだけはDOの`fetch`へ渡す。

編集データ・全文・スナップショット・添付はRPCのストリームで渡し、通常のRPCシリアライズ上限に制限されないようにする。登録・認可・保存競合などの業務エラーは種類とメッセージを結果に含め、公開APIでHTTPステータスへ変換する。

## HTTP API

下表のパスは設定したサーバーオリジンを起点とする。Vault APIには`X-Device-Id`が必須で、未登録の端末を403で拒否する。

| メソッドとパス                         | 入力・結果                                                            |
| -------------------------------------- | --------------------------------------------------------------------- |
| `POST /api/devices`                    | `{id,name}`で端末を登録。削除したIDも再登録できる                     |
| `GET /api/devices`                     | 端末一覧                                                              |
| `PATCH /api/devices/:id`               | `{name}`で端末名を変更。削除した端末は403で拒否する                   |
| `DELETE /api/devices/:id`              | 端末を削除し、各Vaultの接続と未使用の接続券も破棄する                 |
| `GET /api/vaults`                      | Vault一覧                                                             |
| `POST /api/vaults`                     | `{id,name}`でVaultを作成                                              |
| `GET /api/vaults/:id/snapshot`         | 全ファイルのメタデータ、除外、保存進捗                                |
| `GET /api/vaults/:id/files/:fileId`    | Yjsの全状態または変更不能な添付参照                                   |
| `POST /api/vaults/:id/operations`      | `Operation`を受け取り、DO保存後に`OperationResult`を返す              |
| `PUT /api/vaults/:id/blobs/:uuid`      | 生バイト列を転送し、`BlobRef`を返す                                   |
| `GET /api/vaults/:id/blobs/:uuid`      | 添付の生バイト列                                                      |
| `PUT /api/vaults/:id/exclusions`       | `{exclusions:string[]}`で共有除外を更新                               |
| `POST /api/vaults/:id/tickets`         | 完全な接続URLと有効期限を返す                                         |
| `GET /api/vaults/:id/search?q=&limit=` | AI SearchでVault内を検索。`{query,results:[{path,score,text}]}`を返す |
| `PUT /api/vaults/:id/webhook`          | `{url,secret}`で端末の変更通知Webhookを登録                           |
| `DELETE /api/vaults/:id/webhook`       | 端末の変更通知Webhookを削除                                           |
| `GET /ws?vault=uuid&ticket=secret`     | WebSocketへ接続                                                       |

変更通知Webhookは端末ごとに1件で、Vaultの変更から約10秒後に`POST <url>`へ`Authorization: Bearer <secret>`と`{vaultId,revision}`を送る。連続した変更は1回にまとめ、変更内容は含めない。送信は再試行しない。`404`・`410`の応答と端末の削除でWebhookを削除する。

添付PUTには`X-Content-Digest`（SHA-256）と`X-Content-Size`（バイト数）を付ける。サーバーは内容と長さを検証し、確定した長さのストリームとしてR2へ書く。同じID・同じ内容の再送は認め、異なる内容でのID再利用を拒否する。20MBをアプリケーションの上限にはしない。

## 編集と競合

ファイルIDとパスを分離する。`revision`と`pathRevision`はサーバーが単調増加で割り当てる。応答の`previousRevision`と`previousPathRevision`は、適用前の値を表す。クライアントは他端末の変更を含む応答で、未送信操作の競合判定基準を無条件に更新しない。

テキスト更新はbase64のYjs updateとする。作成と削除後の復旧には全状態を送れるようにし、本文は`getText('content')`へ格納する。再接続でも保存済みY.Docを使う。Undoはその端末のエディター操作だけを追跡する。

古い`baseRevision`による削除は、現在の本文を競合コピーへ保護してから元のIDを削除する。削除済みIDへの編集は、新しいIDの競合コピーとして受け入れる。古い`basePathRevision`による移動は現在のパスを返し、先に受理した移動を維持する。削除済みIDの移動は何も変更せずに受理し、送信側は続くsnapshot照合で削除を反映する。同じパスへの独立した新規作成も別名で保持する。

クライアントはIndexedDBへYjs状態・ファイルの基準状態・未送信操作を永続化する。送信を試した操作の`opId`と内容を固定し、同一操作の再送を可能にする。サーバーは受理結果を永続化して重複を排除する。

同じファイルへの操作は積んだ順に送る。パスを使う作成・移動は、それより前に積んだ移動・削除の受理を待ってから送る。先に届くと、サーバーではまだパスが空いておらず、競合コピーになるためである。

ローカルで削除したファイルは、その時点でパスを手放したものとして扱う。削除の受理を待つ間も、同じパスに現れたファイルは新しいIDで作成する。クライアントは削除の受理後にそのファイルの記録を破棄する。サーバーへ一度も送っていないファイルを削除した場合は、削除を送らず、記録と未送信操作をその場で破棄する。

受信本文を書き込む前に、受信状態をIndexedDBへ記録する。起動時はローカル変更の走査より先にこの記録を回復し、本文だけ書込み済みの中断を独立した新規編集として取り込まない。初めて同期する端末は除外設定をまだ知らないため、最初のsnapshotで除外を受け取ってからローカルを走査する。

クライアントは未送信の操作を送る前に、まだ一度も送っていない新規ファイルをsnapshotと突き合わせる。同じパスに同じ内容のファイルがサーバーにあれば、そのIDを引き継いで作成を送らない。初回接続で内容が異なる場合は、確認のうえ作成を送り、サーバーが別名で両方を保持する。

## R2反映

最新版は`vaults/<vaultId>/files/<path>`へ通常ファイルとして保存する。`staging/<vaultId>/<blobUUID>`は添付の内部保存先で、DOが参照する間は保持する。

変更とdirty登録・alarm設定を永続化し、通常10秒後にR2へ反映する。VaultのRPC処理・WebSocket接続処理・alarmを直列化し、古い反映処理が新しい変更を保存済み扱いにしない。移動は新しいパスへの書込み後に旧パスを消す。除外前に受理した変更は、除外後にalarmが動いた場合もR2へ反映する。除外した既存ファイルはR2に残す。`r2Revision`はVaultの反映完了位置を示す。

WebSocketの接続有無を理由にalarmを繰り返さない。未反映データ・未使用接続券・未参照添付の期限から次の処理時刻を決め、仕事がなければalarmを削除する。保存期限と添付掃除の期限はDOストレージに保持する。R2保存通知は保存位置が進んだときだけ送る。

R2はCRDT状態や履歴のバックアップではない。R2の直接編集を同期へ取り込む機能も持たない。
