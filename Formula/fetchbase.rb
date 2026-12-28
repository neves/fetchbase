class Fetchbase < Formula
  desc "Collect HTTP responses in SQLite"
  homepage "https://github.com/neves/fetchbase"
  version "0.0.3"
  license "MIT"

  on_macos do
    on_arm do
      url "https://github.com/neves/fetchbase/releases/download/v#{version}/fetchbase-darwin-arm64", using: :nounzip
      sha256 "7a53faa6598a1923847d46f00dc5ca89d30be93b755aa8d7866d5d99102acd8b"
    end
    on_intel do
      url "https://github.com/neves/fetchbase/releases/download/v#{version}/fetchbase-darwin-x64", using: :nounzip
      sha256 "d921fe2c3128fe608983bfd3a011aa2a65a5eca749d692f532f15d7153002e07"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/neves/fetchbase/releases/download/v#{version}/fetchbase-linux-arm64", using: :nounzip
      sha256 "8794c7286f60619f8df32df12b407da2f79cca22149dfcbc8fa6be09d7a4b58f"
    end
    on_intel do
      url "https://github.com/neves/fetchbase/releases/download/v#{version}/fetchbase-linux-x64", using: :nounzip
      sha256 "ebfdd20b2ff3ed7c7055d3f1eba40c582ebee7913bcf3958973619f41cad5836"
    end
  end

  def install
    bin.install stable.url.split("/").last => "fetchbase"
  end

  test do
    assert_equal version.to_s, shell_output("#{bin}/fetchbase --version").strip
  end
end
