//! Logins. Off by default (`CONSOLE_AUTH=none`). With `oauth` the console is an OAuth 2.1
//! resource server: `/api` and `/mcp` need a bearer JWT, checked against a JWKS for its
//! signature, issuer, audience, time window and scopes. The JWKS is a document given in the
//! environment, a file, or a URL fetched at start (SPEC v0.4 section 5.8).

use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use jsonwebtoken::jwk::JwkSet;
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode};
use serde_json::{Value, json};

/// Where the signing keys come from.
#[derive(Debug, Clone, PartialEq)]
pub enum JwksSource {
    Document(String),
    File(PathBuf),
    Url(String),
}

#[derive(Debug, Clone, PartialEq)]
pub struct OAuthSettings {
    pub issuer: String,
    pub jwks: JwksSource,
    /// The `aud` a token must carry: the public `/mcp` URL unless set.
    pub audience: String,
    /// The protected resource, as the metadata names it.
    pub resource: String,
    pub scopes: Vec<String>,
    pub scopes_supported: Vec<String>,
    pub algorithms: Vec<Algorithm>,
    pub leeway_s: u64,
    /// The public client the UI signs in with.
    pub client_id: Option<String>,
    /// Where the metadata is served, for the challenge.
    pub metadata_url: String,
}

/// Who a valid token names.
#[derive(Debug, Clone, PartialEq)]
pub struct Who {
    pub sub: String,
    pub scopes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum AuthError {
    /// No bearer token: 401.
    Missing,
    /// A token that fails any check: 401, with the reason for the log (never the token).
    Invalid(String),
    /// A valid token without a required scope: 403.
    Scope(String),
}

/// How long an unknown key waits before the JWKS URL is asked again.
const REFETCH_AFTER: Duration = Duration::from_secs(60);

pub struct OAuth {
    pub settings: OAuthSettings,
    keys: RwLock<JwkSet>,
    fetched: Mutex<Option<Instant>>,
}

impl OAuth {
    /// Loads the keys. With none to be had, the console refuses to start.
    pub async fn open(settings: OAuthSettings) -> Result<Arc<Self>, String> {
        let keys = load(&settings.jwks).await?;
        if keys.keys.is_empty() {
            return Err("the JWKS holds no keys".into());
        }
        Ok(Arc::new(Self {
            settings,
            keys: RwLock::new(keys),
            fetched: Mutex::new(Some(Instant::now())),
        }))
    }

    /// Checks a bearer token. `header` is the whole `Authorization` value, if any.
    pub async fn verify(&self, header: Option<&str>) -> Result<Who, AuthError> {
        let token = header
            .and_then(|h| {
                h.strip_prefix("Bearer ")
                    .or_else(|| h.strip_prefix("bearer "))
            })
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .ok_or(AuthError::Missing)?;
        let head = jsonwebtoken::decode_header(token)
            .map_err(|e| AuthError::Invalid(format!("unreadable token header: {e}")))?;
        if !self.settings.algorithms.contains(&head.alg) {
            return Err(AuthError::Invalid(format!(
                "algorithm {:?} is not accepted",
                head.alg
            )));
        }
        let kid = head.kid.clone().unwrap_or_default();
        let mut key = self.key(&kid, head.alg);
        if key.is_none() && matches!(self.settings.jwks, JwksSource::Url(_)) && self.may_refetch() {
            // A key the set does not hold yet: the issuer may have rotated. Ask again, rarely.
            if let Ok(fresh) = load(&self.settings.jwks).await
                && let Ok(mut k) = self.keys.write()
            {
                *k = fresh;
            }
            key = self.key(&kid, head.alg);
        }
        let key = key.ok_or_else(|| AuthError::Invalid(format!("no key '{kid}' in the JWKS")))?;
        let mut v = Validation::new(head.alg);
        v.algorithms = vec![head.alg];
        v.set_issuer(&[&self.settings.issuer]);
        v.set_audience(&[&self.settings.audience]);
        v.leeway = self.settings.leeway_s;
        v.validate_nbf = true;
        v.required_spec_claims = ["exp", "iss", "aud", "sub"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let data =
            decode::<Value>(token, &key, &v).map_err(|e| AuthError::Invalid(e.to_string()))?;
        let claims = data.claims;
        let mut scopes: Vec<String> = claims
            .get("scope")
            .and_then(Value::as_str)
            .map(|s| s.split_whitespace().map(str::to_string).collect())
            .unwrap_or_default();
        if let Some(list) = claims.get("scp").and_then(Value::as_array) {
            scopes.extend(list.iter().filter_map(Value::as_str).map(str::to_string));
        }
        if let Some(missing) = self.settings.scopes.iter().find(|s| !scopes.contains(s)) {
            return Err(AuthError::Scope(missing.clone()));
        }
        let sub = claims
            .get("sub")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        Ok(Who { sub, scopes })
    }

    fn key(&self, kid: &str, alg: Algorithm) -> Option<DecodingKey> {
        let keys = self.keys.read().ok()?;
        let jwk = if kid.is_empty() && keys.keys.len() == 1 {
            keys.keys.first()
        } else {
            keys.find(kid)
        }?;
        // A key that names its own algorithm is used for that one only.
        if let Some(named) = &jwk.common.key_algorithm
            && format!("{named:?}") != format!("{alg:?}")
        {
            return None;
        }
        DecodingKey::from_jwk(jwk).ok()
    }

    fn may_refetch(&self) -> bool {
        let Ok(mut last) = self.fetched.lock() else {
            return false;
        };
        if last.is_some_and(|t| t.elapsed() < REFETCH_AFTER) {
            return false;
        }
        *last = Some(Instant::now());
        true
    }

    /// The challenge a 401 carries.
    pub fn challenge(&self) -> String {
        format!(
            "Bearer resource_metadata=\"{}\"",
            self.settings.metadata_url
        )
    }

    /// RFC 9728 protected-resource metadata.
    pub fn metadata(&self) -> Value {
        json!({
            "resource": self.settings.resource,
            "authorization_servers": [self.settings.issuer],
            "scopes_supported": self.settings.scopes_supported,
            "bearer_methods_supported": ["header"],
        })
    }
}

/// The key set, from wherever it is configured to come from.
async fn load(source: &JwksSource) -> Result<JwkSet, String> {
    let text = match source {
        JwksSource::Document(d) => d.clone(),
        JwksSource::File(p) => {
            std::fs::read_to_string(p).map_err(|e| format!("the JWKS file cannot be read: {e}"))?
        }
        JwksSource::Url(u) => reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| e.to_string())?
            .get(u)
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|e| format!("the JWKS could not be fetched: {e}"))?
            .text()
            .await
            .map_err(|e| format!("the JWKS could not be read: {e}"))?,
    };
    serde_json::from_str(&text).map_err(|e| format!("the JWKS is not a key set: {e}"))
}

#[cfg(test)]
pub(crate) mod testkeys {
    //! A throwaway Ed25519 key pair made for these tests and used nowhere else.
    use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
    use serde_json::{Value, json};

    pub const KID: &str = "test-key-1";
    pub const PRIVATE_PEM: &str = "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIDwoVKC/f/xkewCErAi3faehlSBYKfRpgmbGZtUnt/mO\n-----END PRIVATE KEY-----\n";
    pub const PUBLIC_X: &str = "9CsMlXMaUSwok1TzxxuFFzVblvTi5hdEpfk2fjc6RcE";
    /// Another key, which the JWKS does not hold.
    pub const OTHER_PEM: &str = "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIEolJxPKI/vzFUTtzpk4Zacgsd/buGVMQzFVcUmig5Bg\n-----END PRIVATE KEY-----\n";
    pub const ISSUER: &str = "https://id.example/realms/test";
    pub const AUDIENCE: &str = "http://127.0.0.1:3301/mcp";

    pub fn jwks() -> String {
        json!({"keys": [{"kty": "OKP", "crv": "Ed25519", "x": PUBLIC_X, "kid": KID, "alg": "EdDSA", "use": "sig"}]}).to_string()
    }

    pub fn now() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
    }

    pub fn claims() -> Value {
        json!({"iss": ISSUER, "aud": AUDIENCE, "sub": "user-1", "exp": now() + 300, "iat": now(), "scope": "openid mcp:tools"})
    }

    pub fn sign_with(claims: &Value, pem: &str, kid: &str) -> String {
        let mut h = Header::new(Algorithm::EdDSA);
        h.kid = Some(kid.into());
        encode(
            &h,
            claims,
            &EncodingKey::from_ed_pem(pem.as_bytes()).unwrap(),
        )
        .unwrap()
    }

    pub fn sign(claims: &Value) -> String {
        sign_with(claims, PRIVATE_PEM, KID)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::testkeys::*;
    use super::*;

    pub(crate) fn settings() -> OAuthSettings {
        OAuthSettings {
            issuer: ISSUER.into(),
            jwks: JwksSource::Document(jwks()),
            audience: AUDIENCE.into(),
            resource: AUDIENCE.into(),
            scopes: vec!["mcp:tools".into()],
            scopes_supported: vec!["mcp:tools".into()],
            algorithms: vec![Algorithm::RS256, Algorithm::ES256, Algorithm::EdDSA],
            leeway_s: 30,
            client_id: Some("console-ui".into()),
            metadata_url: "http://127.0.0.1:3301/.well-known/oauth-protected-resource/mcp".into(),
        }
    }

    async fn oauth() -> Arc<OAuth> {
        OAuth::open(settings()).await.unwrap()
    }

    fn bearer(t: &str) -> String {
        format!("Bearer {t}")
    }

    fn invalid(r: Result<Who, AuthError>) -> String {
        match r {
            Err(AuthError::Invalid(why)) => why,
            other => panic!("expected an invalid token, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn a_jwks_document_in_the_environment_needs_no_network() {
        assert!(OAuth::open(settings()).await.is_ok());
        let mut s = settings();
        s.jwks = JwksSource::Document("not json".into());
        assert!(OAuth::open(s).await.is_err());
    }

    #[tokio::test]
    async fn a_good_token_names_who_it_is() {
        let who = oauth()
            .await
            .verify(Some(&bearer(&sign(&claims()))))
            .await
            .unwrap();
        assert_eq!(who.sub, "user-1");
        assert!(who.scopes.contains(&"mcp:tools".to_string()));
    }

    #[tokio::test]
    async fn no_token_is_missing() {
        let o = oauth().await;
        assert_eq!(o.verify(None).await, Err(AuthError::Missing));
        assert_eq!(
            o.verify(Some("Basic dXNlcjpwdw==")).await,
            Err(AuthError::Missing)
        );
    }

    #[tokio::test]
    async fn a_token_signed_by_another_key_is_refused() {
        let t = sign_with(&claims(), OTHER_PEM, KID);
        invalid(oauth().await.verify(Some(&bearer(&t))).await);
    }

    #[tokio::test]
    async fn a_token_naming_a_key_the_jwks_does_not_hold_is_refused() {
        let t = sign_with(&claims(), PRIVATE_PEM, "unknown-kid");
        invalid(oauth().await.verify(Some(&bearer(&t))).await);
    }

    #[tokio::test]
    async fn the_issuer_must_match() {
        let mut c = claims();
        c["iss"] = json!("https://evil.example");
        invalid(oauth().await.verify(Some(&bearer(&sign(&c)))).await);
    }

    #[tokio::test]
    async fn the_audience_must_name_this_resource() {
        let mut c = claims();
        c["aud"] = json!("https://elsewhere.example/mcp");
        invalid(oauth().await.verify(Some(&bearer(&sign(&c)))).await);
        c["aud"] = json!(["https://elsewhere.example/mcp", AUDIENCE]);
        assert!(
            oauth().await.verify(Some(&bearer(&sign(&c)))).await.is_ok(),
            "one of several audiences is enough"
        );
    }

    #[tokio::test]
    async fn an_expired_token_is_refused_beyond_the_leeway() {
        let mut c = claims();
        c["exp"] = json!(now() - 10);
        assert!(
            oauth().await.verify(Some(&bearer(&sign(&c)))).await.is_ok(),
            "inside the 30 s leeway"
        );
        c["exp"] = json!(now() - 120);
        invalid(oauth().await.verify(Some(&bearer(&sign(&c)))).await);
    }

    #[tokio::test]
    async fn a_token_not_yet_valid_is_refused() {
        let mut c = claims();
        c["nbf"] = json!(now() + 600);
        invalid(oauth().await.verify(Some(&bearer(&sign(&c)))).await);
    }

    #[tokio::test]
    async fn a_token_without_a_required_scope_is_a_scope_refusal() {
        let mut c = claims();
        c["scope"] = json!("openid");
        assert!(matches!(
            oauth().await.verify(Some(&bearer(&sign(&c)))).await,
            Err(AuthError::Scope(_))
        ));
        c.as_object_mut().unwrap().remove("scope");
        c["scp"] = json!(["mcp:tools"]);
        assert!(
            oauth().await.verify(Some(&bearer(&sign(&c)))).await.is_ok(),
            "scp as a list is read too"
        );
    }

    #[tokio::test]
    async fn a_token_in_an_algorithm_not_allowed_is_refused() {
        let mut s = settings();
        s.algorithms = vec![Algorithm::RS256];
        let o = OAuth::open(s).await.unwrap();
        invalid(o.verify(Some(&bearer(&sign(&claims())))).await);
    }

    #[tokio::test]
    async fn the_metadata_names_the_issuer_and_the_challenge_points_at_it() {
        let o = oauth().await;
        assert_eq!(o.metadata()["authorization_servers"], json!([ISSUER]));
        assert_eq!(o.metadata()["resource"], json!(AUDIENCE));
        assert_eq!(
            o.challenge(),
            "Bearer resource_metadata=\"http://127.0.0.1:3301/.well-known/oauth-protected-resource/mcp\""
        );
    }
}
