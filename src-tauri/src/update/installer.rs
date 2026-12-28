//! Replaces the installed app by a downloaded package.
use std::path::Path;
use std::process::{Command, Output};

use super::failed;
use crate::error::Result;

fn run(command: &mut Command) -> Result<Output> {
    let output = command.output().map_err(failed)?;
    if output.status.success() {
        return Ok(output);
    }
    let program = command.get_program().to_string_lossy();
    let details = String::from_utf8_lossy(&output.stderr);
    Err(failed(format!("{program} stopped with an error. {}", details.trim())))
}

#[cfg(windows)]
pub fn install(_package: &Path) -> Result<()> {
    Err(failed("Windows installs updates from the website."))
}

/// Asks for the password of an administrator, as packages belong to the system.
#[cfg(target_os = "linux")]
pub fn install(package: &Path) -> Result<()> {
    let managers: [(&str, &[&str]); 4] = [
        ("zypper", &["--non-interactive", "--no-refresh", "install", "--allow-unsigned-rpm", "-f"]),
        ("dnf", &["install", "--nogpgcheck", "-y"]),
        ("yum", &["install", "--nogpgcheck", "-y"]),
        ("rpm", &["-Uvh", "--replacepkgs", "--replacefiles", "--nodeps"]),
    ];
    let installed = managers.iter().find_map(|(name, arguments)| {
        let program = Path::new("/usr/bin").join(name);
        program.exists().then_some((program, arguments))
    });
    let (program, arguments) = installed.ok_or_else(|| failed("No package manager for RPM packages was found."))?;
    run(Command::new("pkexec").arg("--disable-internal-agent").arg(program).args(*arguments).arg(package))?;
    Ok(())
}

#[cfg(target_os = "macos")]
pub fn install(package: &Path) -> Result<()> {
    let executable = std::env::current_exe().map_err(failed)?;
    let app = executable.ancestors().find(|path| path.extension().is_some_and(|extension| extension == "app"));
    replace_app(app.ok_or_else(|| failed("MongoG does not run from an app bundle."))?, package)
}

/// Puts the app of the archive in the place of the running one if the same
/// developer signed both.
#[cfg(any(target_os = "macos", test))]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn replace_app(app: &Path, archive: &Path) -> Result<()> {
    let folder = app.parent().expect("an app lies in a folder");
    // Next to the app, so that moving it into place cannot stop halfway.
    let staging = folder.join(format!(".mongog-update-{}", crate::util::new_id()));
    std::fs::create_dir(&staging).map_err(|error| {
        failed(format!("MongoG cannot be replaced in {}: {error}. Move it to Applications.", folder.display()))
    })?;
    let replaced = unpack(app, archive, &staging).and_then(|new| swap(app, &new, &staging.join("previous")));
    let _ = std::fs::remove_dir_all(&staging);
    replaced
}

#[cfg(any(target_os = "macos", test))]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn unpack(app: &Path, archive: &Path, staging: &Path) -> Result<std::path::PathBuf> {
    run(Command::new("/usr/bin/ditto").args(["-x", "-k"]).arg(archive).arg(staging))?;
    let new = staging.join("MongoG.app");
    let signature = run(Command::new("/usr/bin/codesign").args(["-d", "-r-"]).arg(app))?;
    let signature = String::from_utf8_lossy(&signature.stdout).into_owned();
    let requirement = signature.lines().find_map(|line| line.trim_start_matches("# ").strip_prefix("designated => "));
    let requirement = requirement.ok_or_else(|| failed("This copy of MongoG is not signed."))?;
    let mut verify = Command::new("/usr/bin/codesign");
    run(verify.args(["--verify", "--deep", "--strict", "-R"]).arg(format!("={requirement}")).arg(&new))?;
    Ok(new)
}

#[cfg(any(target_os = "macos", test))]
fn swap(app: &Path, new: &Path, previous: &Path) -> Result<()> {
    std::fs::rename(app, previous).map_err(failed)?;
    std::fs::rename(new, app).map_err(|error| {
        let _ = std::fs::rename(previous, app);
        failed(error)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_swap_keeps_the_app() {
        let folder = tempfile::tempdir().unwrap();
        let [app, new, previous] = ["MongoG.app", "new", "previous"].map(|name| folder.path().join(name));
        std::fs::write(&app, "old").unwrap();
        assert!(swap(&app, &new, &previous).is_err());
        assert_eq!(std::fs::read(&app).unwrap(), b"old");
        std::fs::write(&new, "new").unwrap();
        swap(&app, &new, &previous).unwrap();
        assert_eq!(std::fs::read(&app).unwrap(), b"new");
    }
}
