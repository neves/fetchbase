class Fetchbase < Formula
  desc "Collect HTTP responses in SQLite"
  homepage "https://github.com/neves/fetchbase"
  version "0.0.5"
  license "MIT"

  on_macos do
    on_arm do
      url "https://github.com/neves/fetchbase/releases/download/v#{version}/fetchbase-darwin-arm64", using: :nounzip
      sha256 "4bfdbfc6acb963980d21ee9f860bdb8235dec620633fc3c4ffb5e79a294d5d1e"
    end
    on_intel do
      url "https://github.com/neves/fetchbase/releases/download/v#{version}/fetchbase-darwin-x64", using: :nounzip
      sha256 "08650d6398b124b454508c5ef08db41de083972c2d0c03bde723c86db40dfb91"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/neves/fetchbase/releases/download/v#{version}/fetchbase-linux-arm64", using: :nounzip
      sha256 "d671be3b80868a5b0e8a2ddfcb10627a12a5216ac03b8f9e171e1482d2d486ab"
    end
    on_intel do
      url "https://github.com/neves/fetchbase/releases/download/v#{version}/fetchbase-linux-x64", using: :nounzip
      sha256 "59004fa686718e67a37448ec0cd34d5bdb3aae4e9b3b6f928b241964fc9e4e64"
    end
  end

  def install
    bin.install stable.url.split("/").last => "fetchbase"
  end

  test do
    assert_equal version.to_s, shell_output("#{bin}/fetchbase --version").strip
  end
end
