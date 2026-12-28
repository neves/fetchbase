class Fetchbase < Formula
  desc "Collect HTTP responses in SQLite"
  homepage "https://github.com/neves/fetchbase"
  version "0.0.4"
  license "MIT"

  on_macos do
    on_arm do
      url "https://github.com/neves/fetchbase/releases/download/v#{version}/fetchbase-darwin-arm64", using: :nounzip
      sha256 "4a9f4a975ad213a0f2557dc893e2ad29cec2841617762dfb63e34e4eae1b54f6"
    end
    on_intel do
      url "https://github.com/neves/fetchbase/releases/download/v#{version}/fetchbase-darwin-x64", using: :nounzip
      sha256 "902f3ab03538eb8b1da0ef1dd72007c1f34aea2a351a609db3e2d34819959c92"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/neves/fetchbase/releases/download/v#{version}/fetchbase-linux-arm64", using: :nounzip
      sha256 "95113c84ed9dadfef2048bd94a6dbb77a1cea6343ef6bae677a53a4457a8a2ea"
    end
    on_intel do
      url "https://github.com/neves/fetchbase/releases/download/v#{version}/fetchbase-linux-x64", using: :nounzip
      sha256 "7849d70a18f586de99f0892ed81e69ca3e10d215200542b9d8b2896470626f45"
    end
  end

  def install
    bin.install stable.url.split("/").last => "fetchbase"
  end

  test do
    assert_equal version.to_s, shell_output("#{bin}/fetchbase --version").strip
  end
end
