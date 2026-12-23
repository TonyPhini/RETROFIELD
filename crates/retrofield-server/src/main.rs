//! Server di sincronizzazione di RETROFIELD.
//!
//! ```text
//! retrofield-server [--data DIR] [--host 127.0.0.1] [--port 8787] [--web DIR]
//! RETROFIELD_USERS="antonio:token1,marco:token2"   (senza: modalità aperta, solo per prove)
//! ```

mod store;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use rgis_core::Project;
use serde::Deserialize;
use serde_json::json;
use store::{Sent, Store};
use tokio::sync::Mutex;
use tower_http::cors::CorsLayer;
use tower_http::services::{ServeDir, ServeFile};

struct AppState {
    store: Store,
    /// token → nome utente; vuoto = modalità aperta.
    users: HashMap<String, String>,
    /// Una scrittura alla volta: le sincronizzazioni non si sovrappongono.
    write_lock: Mutex<()>,
}

type Shared = Arc<AppState>;

struct ApiError(StatusCode, String);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        ApiError(StatusCode::BAD_REQUEST, format!("{e:#}"))
    }
}

type ApiResult<T> = Result<T, ApiError>;

/// Chi sta facendo la richiesta: dal token se gli utenti sono configurati,
/// altrimenti dall'intestazione `X-RETROFIELD-User`.
fn author(state: &AppState, headers: &HeaderMap) -> ApiResult<String> {
    let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    if state.users.is_empty() {
        return Ok(header("x-retrofield-user").unwrap_or("anonimo").to_string());
    }
    header("authorization")
        .and_then(|v| v.strip_prefix("Bearer "))
        .and_then(|token| state.users.get(token).cloned())
        .ok_or_else(|| ApiError(StatusCode::UNAUTHORIZED, "missing or invalid token".into()))
}

fn require_project(state: &AppState, name: &str) -> ApiResult<()> {
    if state.store.exists(name) {
        Ok(())
    } else {
        Err(ApiError(
            StatusCode::NOT_FOUND,
            format!("project {name:?} not found"),
        ))
    }
}

async fn list(State(s): State<Shared>, h: HeaderMap) -> ApiResult<impl IntoResponse> {
    author(&s, &h)?;
    Ok(Json(s.store.list()?))
}

async fn create(
    State(s): State<Shared>,
    Path(name): Path<String>,
    h: HeaderMap,
    body: Bytes,
) -> ApiResult<impl IntoResponse> {
    let who = author(&s, &h)?;
    let project = Project::from_json(std::str::from_utf8(&body).map_err(anyhow::Error::from)?)
        .map_err(anyhow::Error::from)?;
    let _guard = s.write_lock.lock().await;
    if s.store.exists(&name) {
        return Err(ApiError(
            StatusCode::CONFLICT,
            format!("project {name:?} already exists"),
        ));
    }
    let version = s.store.create(&name, &project, &who)?;
    Ok((StatusCode::CREATED, Json(json!({ "version": version }))))
}

async fn latest(
    State(s): State<Shared>,
    Path(name): Path<String>,
    h: HeaderMap,
) -> ApiResult<impl IntoResponse> {
    author(&s, &h)?;
    require_project(&s, &name)?;
    let (version, project) = s.store.latest(&name)?;
    Ok(Json(json!({ "version": version, "project": project })))
}

async fn versions(
    State(s): State<Shared>,
    Path(name): Path<String>,
    h: HeaderMap,
) -> ApiResult<impl IntoResponse> {
    author(&s, &h)?;
    require_project(&s, &name)?;
    Ok(Json(s.store.meta(&name)?.versions))
}

async fn version(
    State(s): State<Shared>,
    Path((name, v)): Path<(String, u32)>,
    h: HeaderMap,
) -> ApiResult<impl IntoResponse> {
    author(&s, &h)?;
    require_project(&s, &name)?;
    Ok(Json(s.store.version(&name, v)?))
}

async fn diff_versions(
    State(s): State<Shared>,
    Path((name, v1, v2)): Path<(String, u32, u32)>,
    h: HeaderMap,
) -> ApiResult<impl IntoResponse> {
    author(&s, &h)?;
    require_project(&s, &name)?;
    Ok(Json(s.store.diff_versions(&name, v1, v2)?))
}

async fn list_files(
    State(s): State<Shared>,
    Path(name): Path<String>,
    h: HeaderMap,
) -> ApiResult<impl IntoResponse> {
    author(&s, &h)?;
    require_project(&s, &name)?;
    Ok(Json(s.store.list_files(&name)?))
}

async fn download_rgis(
    State(s): State<Shared>,
    Path(name): Path<String>,
    h: HeaderMap,
) -> ApiResult<Response> {
    author(&s, &h)?;
    require_project(&s, &name)?;
    let (_v, project) = s.store.latest(&name)?;
    let json = serde_json::to_vec_pretty(&project).map_err(anyhow::Error::from)?;
    let disp = format!("attachment; filename=\"{name}.rgis\"");
    Ok((
        [
            (
                "content-type",
                "application/json; charset=utf-8".to_string(),
            ),
            ("content-disposition", disp),
        ],
        json,
    )
        .into_response())
}

async fn dashboard() -> impl IntoResponse {
    (
        [("content-type", "text/html; charset=utf-8")],
        include_str!("dashboard.html"),
    )
}

#[derive(Deserialize)]
struct SyncRequest {
    base_version: u32,
    project: Project,
    /// Dalle app dopo la 0.3.4: vedi `Sent`.
    sync_id: Option<String>,
    base: Option<Project>,
}

async fn sync(
    State(s): State<Shared>,
    Path(name): Path<String>,
    h: HeaderMap,
    Json(req): Json<SyncRequest>,
) -> ApiResult<impl IntoResponse> {
    let who = author(&s, &h)?;
    require_project(&s, &name)?;
    let _guard = s.write_lock.lock().await;
    Ok(Json(s.store.sync(
        &name,
        req.base_version,
        &req.project,
        &who,
        Sent {
            id: req.sync_id.as_deref(),
            base: req.base.as_ref(),
        },
    )?))
}

/// La ricevuta di un invio, o `null` se non è arrivato.
async fn applied(
    State(s): State<Shared>,
    Path((name, id)): Path<(String, String)>,
    h: HeaderMap,
) -> ApiResult<impl IntoResponse> {
    author(&s, &h)?;
    require_project(&s, &name)?;
    // Un invio ancora in corso finisce prima di rispondere.
    let _guard = s.write_lock.lock().await;
    Ok(Json(s.store.applied(&name, &id)?))
}

async fn put_file(
    State(s): State<Shared>,
    Path((name, rel)): Path<(String, String)>,
    h: HeaderMap,
    body: Bytes,
) -> ApiResult<impl IntoResponse> {
    author(&s, &h)?;
    require_project(&s, &name)?;
    let path = s.store.file_path(&name, &rel)?;
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(anyhow::Error::from)?;
    }
    tokio::fs::write(&path, &body)
        .await
        .map_err(anyhow::Error::from)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn get_file(
    State(s): State<Shared>,
    Path((name, rel)): Path<(String, String)>,
    h: HeaderMap,
) -> ApiResult<Response> {
    author(&s, &h)?;
    let path = s.store.file_path(&name, &rel)?;
    match tokio::fs::read(&path).await {
        Ok(bytes) => {
            let mime = match path
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_lowercase)
                .as_deref()
            {
                Some("jpg" | "jpeg") => "image/jpeg",
                Some("png") => "image/png",
                Some("heic") => "image/heic",
                Some("webp") => "image/webp",
                _ => "application/octet-stream",
            };
            Ok(([("content-type", mime)], bytes).into_response())
        }
        Err(_) => Err(ApiError(
            StatusCode::NOT_FOUND,
            format!("file {rel:?} not found"),
        )),
    }
}

struct Args {
    data: PathBuf,
    host: String,
    port: u16,
    web: PathBuf,
}

fn parse_args() -> anyhow::Result<Args> {
    let mut args = Args {
        data: "retrofield-data".into(),
        host: "127.0.0.1".into(),
        port: 8787,
        web: "apps/retrofield/dist".into(),
    };
    let mut it = std::env::args().skip(1);
    while let Some(flag) = it.next() {
        let mut value = || {
            it.next()
                .ok_or_else(|| anyhow::anyhow!("manca il valore di {flag}"))
        };
        match flag.as_str() {
            "--data" => args.data = value()?.into(),
            "--host" => args.host = value()?,
            "--port" => args.port = value()?.parse()?,
            "--web" => args.web = value()?.into(),
            _ => anyhow::bail!("opzione sconosciuta: {flag}"),
        }
    }
    Ok(args)
}

fn parse_users(spec: &str) -> HashMap<String, String> {
    spec.split(',')
        .filter_map(|pair| pair.trim().split_once(':'))
        .map(|(user, token)| (token.to_string(), user.to_string()))
        .collect()
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args = parse_args()?;
    let users = std::env::var("RETROFIELD_USERS")
        .map(|s| parse_users(&s))
        .unwrap_or_default();
    if users.is_empty() {
        eprintln!(
            "ATTENZIONE: RETROFIELD_USERS non impostato, server aperto a chiunque lo raggiunga"
        );
    }
    let state = Arc::new(AppState {
        store: Store::open(&args.data)?,
        users,
        write_lock: Mutex::new(()),
    });

    let api = Router::new()
        .route("/health", get(|| async { "ok" }))
        .route("/projects", get(list))
        .route("/projects/{name}", get(latest).post(create))
        .route("/projects/{name}/versions", get(versions))
        .route("/projects/{name}/versions/{v}", get(version))
        .route("/projects/{name}/diff/{v1}/{v2}", get(diff_versions))
        .route("/projects/{name}/download", get(download_rgis))
        .route("/projects/{name}/files", get(list_files))
        .route("/projects/{name}/sync", post(sync))
        .route("/projects/{name}/sync/{id}", get(applied))
        .route(
            "/projects/{name}/files/{*path}",
            get(get_file).put(put_file),
        )
        .layer(DefaultBodyLimit::max(64 * 1024 * 1024))
        .with_state(state);

    let web = ServeDir::new(&args.web).fallback(ServeFile::new(args.web.join("index.html")));
    let app = Router::new()
        .route("/dashboard", get(dashboard))
        .nest("/api", api)
        .fallback_service(web)
        .layer(CorsLayer::permissive());

    let addr: SocketAddr = format!("{}:{}", args.host, args.port).parse()?;
    println!(
        "RETROFIELD server su http://{addr} · dati in {}",
        args.data.display()
    );
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app).await?;
    Ok(())
}
