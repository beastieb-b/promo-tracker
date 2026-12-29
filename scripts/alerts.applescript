-- Promo Tracker Alerts: shows the notification Promo Tracker left in alert.txt
-- (line 1 title, line 2 message). A real app so macOS can ask once for permission.
on run
	set f to (POSIX path of (path to application support from user domain)) & "Promo Tracker/alert.txt"
	try
		set txt to read (POSIX file f) as «class utf8»
	on error
		return
	end try
	set AppleScript's text item delimiters to linefeed
	set parts to text items of txt
	set t to item 1 of parts
	set m to ""
	if (count of parts) > 1 then set m to item 2 of parts
	display notification m with title t sound name "Glass"
	delay 2
end run
