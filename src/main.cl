// Native port in progress; bin/steak-dsh is still the shipped launcher.
mod args;
mod model_spec;
mod overlay;
mod render;
mod semver;

fn main() {
    eprintln!("steak-dsh: the native launcher is not complete; run bin/steak-dsh");
    std::process::exit(78);
}
