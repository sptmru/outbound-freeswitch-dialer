function xml(value) {
  gsub(/&/, "\\&amp;", value)
  gsub(/</, "\\&lt;", value)
  gsub(/>/, "\\&gt;", value)
  gsub(/"/, "\\&quot;", value)
  gsub(/'/, "\\&apos;", value)
  gsub(/[$]/, "\\&#36;", value)
  return value
}
function parameter(name, value) {
  printf "    <param name=\"%s\" value=\"%s\"/>\n", name, xml(value)
}
BEGIN {
  print "<include>"
}
{
  first = index($0, "|")
  extension = substr($0, 1, first-1)
  remainder = substr($0, first+1)
  second = index(remainder, "|")
  username = substr(remainder, 1, second-1)
  password = substr(remainder, second+1)
  if (!first || !second || extension !~ /^[0-9]+$/ || length(extension)>12 ||
      !length(username) || !length(password) || username ~ /[[:cntrl:]]/ ||
      password ~ /[[:cntrl:]]/ || seen[extension]++) {
    failed = 1
    exit 1
  }
  printf "  <gateway name=\"maxotel-%s\">\n", extension
  parameter("username", username)
  parameter("password", password)
  parameter("proxy", ENVIRON["MAXOTEL_SIP_PROXY"])
  parameter("context", "maxotel-ingress")
  parameter("extension", extension)
  parameter("extension-in-contact", "false")
  parameter("register", "true")
  parameter("expire-seconds", "60")
  parameter("retry-seconds", "10")
  print "  </gateway>"
}
END {
  if (failed || !NR) exit 1
  print "</include>"
}
