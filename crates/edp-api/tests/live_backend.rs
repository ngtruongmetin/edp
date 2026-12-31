use std::sync::Arc;

use edp_api::{ApiClient, ApiError, MemorySessionStore};

#[tokio::test]
async fn reads_public_login_and_schedule_contracts_from_live_backend() {
    let Ok(base_url) = std::env::var("EDP_API_BASE_URL") else {
        return;
    };
    let api = ApiClient::new(&base_url, Arc::new(MemorySessionStore::default())).unwrap();

    let classes = api.classes().await.unwrap();
    assert!(!classes.is_empty());
    assert!(
        classes
            .iter()
            .all(|class| class.id > 0 && !class.name.is_empty())
    );

    let weeks = api.schedule().await.unwrap();
    assert!(!weeks.is_empty());
    assert!(weeks.iter().all(|week| week.id > 0));

    assert!(matches!(
        api.current_user().await,
        Err(ApiError::Server { status, .. }) if status.as_u16() == 401
    ));

    if let (Ok(username), Ok(password)) = (
        std::env::var("EDP_API_TEST_ADMIN_USERNAME"),
        std::env::var("EDP_API_TEST_ADMIN_PASSWORD"),
    ) {
        let login = api.login_admin(&username, &password).await.unwrap();
        assert!(login.success);
        assert_eq!(login.role, "admin");
        assert_eq!(api.current_user().await.unwrap().role, "admin");
        api.logout().await.unwrap();
    }

    if let (Ok(class_name), Ok(password)) = (
        std::env::var("EDP_API_TEST_CLASS_NAME"),
        std::env::var("EDP_API_TEST_CLASS_PASSWORD"),
    ) {
        for role in ["gvcn", "ban_can_su", "co_do"] {
            let login = api.login_class(role, &class_name, &password).await.unwrap();
            assert!(login.success);
            assert_eq!(login.role, role);
            let user = api.current_user().await.unwrap();
            assert_eq!(user.role, role);
            assert_eq!(user.class_name.as_deref(), Some(class_name.as_str()));
            api.logout().await.unwrap();
        }
    }
}
