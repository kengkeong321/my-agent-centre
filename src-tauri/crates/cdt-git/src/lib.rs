//! The GitHub tab's main-process side: main/git.js (git), main/github-repos.js (github_repos) and
//! main/avatars.js (avatars), plus the fetch they are given (fetch) and the JavaScript value and path
//! rules the ports keep (js, npath).
pub mod avatars;
pub mod fetch;
pub mod git;
pub mod github_repos;
pub mod js;
pub mod npath;

pub use avatars::Avatars;
pub use git::Git;
pub use github_repos::GithubRepos;
