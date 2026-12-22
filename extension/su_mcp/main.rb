# SU MCP Bridge - main
# Socket server running inside SketchUp. Each connection sends 1 JSON line:
#   {"id": 1, "cmd": "model_info", "params": {...}}\n
# and receives 1 JSON line back:
#   {"id": 1, "ok": true, "result": ...}\n   or   {"id": 1, "ok": false, "error": "..."}\n
# Listens on 127.0.0.1 only (never exposed to the network). Every command except ping must carry the access token the
# bridge writes at start into <Plugins>/su_mcp/token_<port>.txt, a file only this user's programs can read
# (menu Extensions > SU MCP Bridge > Require access token turns the check off).
# Exchange units: mm (length), m2 (area), m3 (volume).
# Log (command name, duration, errors; parameters/code are not logged - error messages may contain file names): <Sketchup.temp_dir>/su_mcp.log - menu Extensions > SU MCP Bridge > Open log file.
# The source keeps Ruby 2.2 syntax so it runs on SketchUp 2017 -> 2026.
require 'sketchup.rb'
require 'socket'
require 'json'
require 'stringio'
require 'tmpdir'
require 'fileutils'
begin
  require 'securerandom'
rescue LoadError
  nil
end

module KhuongDoan
  module SuMcp
    VERSION      = '1.10.0'.freeze
    HOST         = '127.0.0.1'.freeze
    DEFAULT_PORT = 9876
    IN_TO_MM     = 25.4
    IN2_TO_M2    = 0.00064516
    IN3_TO_M3    = 1.6387064e-05
    MAX_TEXT     = 50_000
    MAX_REQUEST  = 16 * 1024 * 1024
    LOG_MAX      = 1_000_000

    def self.valid_port(v)
      n = begin
        Integer(v.to_s)
      rescue StandardError
        nil
      end
      return n if n && n >= 1024 && n <= 65_535
      @port_warning = "Configured port '#{v}' is invalid (1024-65535), using #{DEFAULT_PORT}."
      DEFAULT_PORT
    end

    PORT = valid_port(Sketchup.read_default('SuMcp', 'port', DEFAULT_PORT)) unless const_defined?(:PORT, false)

    # Keep state when the file is reloaded (load) while SketchUp is running.
    @server     = nil unless defined?(@server)
    @timer      = nil unless defined?(@timer)
    @busy       = false unless defined?(@busy)
    @last_error = nil unless defined?(@last_error)
    @last_cmd   = nil unless defined?(@last_cmd)
    @token      = nil unless defined?(@token)

    class BadToken < StandardError; end

    # ------------------------------------------------------------------
    # Access: a token for this session, and the switch for run_ruby (both kept in the SketchUp preferences)
    # ------------------------------------------------------------------
    def self.auth_on?
      Sketchup.read_default('SuMcp', 'auth', true) != false
    end

    def self.ruby_on?
      Sketchup.read_default('SuMcp', 'run_ruby', true) != false
    end

    def self.token_path
      dir = Sketchup.find_support_file('Plugins')
      dir ? File.join(dir, 'su_mcp', "token_#{PORT}.txt") : nil
    end

    # A new token, written where the MCP server of the same user reads it. Without the file there is no check
    # (the server could not learn the token).
    def self.make_token
      @token = nil
      path = token_path
      unless auth_on? && path
        File.delete(path) if path && File.exist?(path)
        return nil
      end
      tok = defined?(SecureRandom) ? SecureRandom.hex(24) : Array.new(48) { rand(16).to_s(16) }.join
      FileUtils.mkdir_p(File.dirname(path))
      File.open(path, 'w') { |f| f.write(tok) }
      @token = tok
    rescue StandardError => e
      @token = nil
      log("token_failed #{e.class}: #{e.message}")
      nil
    end

    # ------------------------------------------------------------------
    # Server lifecycle
    # ------------------------------------------------------------------
    def self.running?
      !@server.nil?
    end

    # manual = true when clicked from the menu: show errors in a message box (at SketchUp startup only record them, no popup).
    def self.start(manual = false)
      return true if running?
      @server = TCPServer.new(HOST, PORT)
      @timer  = UI.start_timer(0.1, true) { poll }
      make_token
      @last_error = nil
      status_text("running #{HOST}:#{PORT}")
      log("start #{HOST}:#{PORT} bridge=#{VERSION} sketchup=#{Sketchup.version} ruby=#{RUBY_VERSION}")
      puts "[SU MCP] Listening on #{HOST}:#{PORT}"
      true
    rescue StandardError => e
      @server = nil
      @last_error =
        if e.is_a?(Errno::EADDRINUSE)
          "Port #{PORT} is used by another SketchUp window (or another program). " \
          "Claude is controlling that window (ask Claude to 'ping' to see the model name). " \
          'To use this window: close the other one, then click Extensions > SU MCP Bridge > Start server.'
        elsif e.is_a?(Errno::EACCES)
          "Windows does not allow port #{PORT} (it may be in a range reserved by Windows/Hyper-V: " \
          "'netsh interface ipv4 show excludedportrange protocol=tcp'). Change the port: Extensions > SU MCP Bridge > Change port..."
        else
          "Could not start the server: #{e.class}: #{e.message}"
        end
      log("start_failed #{e.class}: #{e.message}")
      puts "[SU MCP] #{@last_error}"
      UI.messagebox(@last_error) if manual
      false
    end

    def self.stop
      UI.stop_timer(@timer) if @timer
      @timer = nil
      begin
        @server.close if @server
      rescue StandardError
        nil
      end
      @server = nil
      begin
        File.delete(token_path) if @token && token_path && File.exist?(token_path)
      rescue StandardError
        nil
      end
      @token = nil
      status_text('stopped')
      log('stop')
      puts '[SU MCP] Stopped.'
    end

    def self.poll
      return if @busy || @server.nil?
      begin
        client = @server.accept_nonblock
      rescue IO::WaitReadable, Errno::EINTR, Errno::EAGAIN
        return
      end
      @busy = true
      begin
        handle_client(client)
      ensure
        @busy = false
      end
    rescue NoMemoryError, SignalException
      raise
    rescue Exception => e # rubocop:disable Lint/RescueException
      puts "[SU MCP] Poll error: #{e.class}: #{e.message}"
    end

    # Read 1 request line: at most `total` seconds in total and at most MAX_REQUEST bytes,
    # so a stray connection (e.g. a port scan) cannot freeze SketchUp.
    def self.read_line(client, total = 5)
      buf = String.new
      deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + total
      loop do
        left = deadline - Process.clock_gettime(Process::CLOCK_MONOTONIC)
        raise 'Timed out waiting for request data from client' if left <= 0
        raise 'Timed out waiting for request data from client' unless IO.select([client], nil, nil, left)
        begin
          buf << client.readpartial(65_536)
        rescue EOFError
          break
        end
        raise 'Request too large' if buf.bytesize > MAX_REQUEST
        break if buf.include?("\n")
      end
      buf.force_encoding('UTF-8').split("\n", 2).first.to_s
    end

    # Always reply and always close the socket, even when run_ruby code calls exit/recurses infinitely
    # or the result contains non-UTF-8 strings (TCVN3/VNI...).
    def self.handle_client(client)
      req_id = nil
      cmd = nil
      code_size = nil
      t0 = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      begin
        begin
          req = JSON.parse(read_line(client))
          req_id = req['id']
          cmd = req['cmd'].to_s
          params = req['params'] || {}
          if @token && cmd != 'ping' && req['token'].to_s != @token
            raise BadToken, 'This SketchUp bridge only runs commands that carry its access token. Update the SketchUp MCP ' \
                  'server (the Claude extension) to 1.7 or later; or turn the check off in SketchUp: Extensions > SU MCP ' \
                  'Bridge > Require access token.'
          end
          if req['expires'].is_a?(Numeric) && Time.now.to_f * 1000 > req['expires']
            raise "Command '#{cmd}' was not run: it waited in SketchUp past its time limit (the client had given up)"
          end
          code_size = params['code'].to_s.size if cmd == 'run_ruby'
          resp = { 'id' => req_id, 'ok' => true, 'result' => dispatch(cmd, params) }
        rescue NoMemoryError, SignalException
          raise
        rescue Exception => e # rubocop:disable Lint/RescueException
          full = e.backtrace || []
          bt = (full[0, 5] + full.grep(/\Amcp_run_ruby:/).first(3)).uniq.map { |l| utf8(l) }
          resp = { 'id' => req_id, 'ok' => false, 'error' => utf8("#{e.class}: #{e.message}"), 'backtrace' => bt }
          resp['code'] = 'BAD_TOKEN' if e.is_a?(BadToken) # refused before anything ran
        end
        out = begin
          JSON.generate(resp)
        rescue StandardError => e
          resp = { 'id' => req_id.is_a?(Integer) ? req_id : nil, 'ok' => false,
                   'error' => "Command '#{utf8(cmd)}' HAS RUN in SketchUp but its result could not be sent " \
                              "(#{e.class}: #{utf8(e.message)[0, 200]}). Do not run it again; call model_info/selection_info to check." }
          JSON.generate(resp)
        end
        begin
          client.write(out + "\n")
        rescue StandardError => e
          puts "[SU MCP] Could not send response: #{e.message}"
        end
        ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - t0) * 1000).round
        @last_cmd = [cmd || '?', Time.now, resp['ok'] ? true : false, ms]
        detail = resp['ok'] ? 'ok' : "ERR #{resp['error'].to_s[0, 300]}"
        log("#{cmd || '?'} #{ms}ms #{detail}#{code_size ? " code_chars=#{code_size}" : ''}")
      ensure
        begin
          client.close
        rescue StandardError
          nil
        end
      end
    end

    # ------------------------------------------------------------------
    # Diagnostics: status bar, log, status dialog
    # ------------------------------------------------------------------
    def self.status_text(text)
      Sketchup.status_text = "SU MCP: #{text}"
    rescue StandardError
      nil
    end

    def self.log_path
      dir = begin
        Sketchup.temp_dir
      rescue StandardError
        Dir.tmpdir
      end
      File.join(dir, 'su_mcp.log')
    end

    # Write with File (not puts, because run_ruby temporarily replaces $stdout). Never breaks a command.
    def self.log(line)
      path = log_path
      begin
        if File.exist?(path) && File.size(path) > LOG_MAX
          File.delete(path + '.1') if File.exist?(path + '.1')
          File.rename(path, path + '.1')
        end
      rescue StandardError
        nil # file is open/locked: keep appending to the current file
      end
      File.open(path, 'a:UTF-8') { |f| f.puts("#{Time.now.strftime('%Y-%m-%d %H:%M:%S')} #{utf8(line)}") }
    rescue StandardError => e
      unless @log_warned
        @log_warned = true
        warn "[SU MCP] Could not write log #{path}: #{e.message}"
      end
    end

    def self.status_report
      title = model ? utf8(model.title) : ''
      lines = [running? ? "SU MCP Bridge v#{VERSION}: RUNNING on #{HOST}:#{PORT}" : "SU MCP Bridge v#{VERSION}: STOPPED"]
      lines << "Model: #{title.empty? ? '(untitled)' : title}"
      lines << "Startup error: #{@last_error}" if @last_error
      lines << "Warning: #{@port_warning}" if @port_warning
      if @last_cmd
        c, t, ok, ms = @last_cmd
        lines << "Last command: #{c} at #{t.strftime('%H:%M:%S')} (#{ok ? 'OK' : 'ERROR'}, #{ms} ms)"
      end
      lines << "Access token: #{@token ? 'required' : 'not required'}; run_ruby: #{ruby_on? ? 'allowed' : 'turned off'}"
      lines << "Log file: #{log_path}"
      lines.join("\n")
    end

    def self.open_log
      path = log_path
      if File.exist?(path)
        UI.openURL('file:///' + path.tr('\\', '/'))
      else
        UI.messagebox("No log file yet: #{path}")
      end
    end

    # Change the bridge port (saved in SketchUp preferences); requires restarting SketchUp and setting the same port in Claude.
    def self.change_port_dialog
      res = UI.inputbox(['Port (1024-65535):'], [PORT.to_s], 'SU MCP Bridge - Change port')
      return unless res
      n = begin
        Integer(res[0].to_s.strip)
      rescue StandardError
        nil
      end
      unless n && n >= 1024 && n <= 65_535
        UI.messagebox('Invalid port (1024-65535).')
        return
      end
      Sketchup.write_default('SuMcp', 'port', n)
      log("port_changed #{PORT} -> #{n}")
      UI.messagebox("Port #{n} saved.\n1) Fully quit and reopen SketchUp.\n" \
                    "2) In Claude: Settings > Extensions > SketchUp MCP > Configure, set port #{n}.")
    end

    COMMANDS = %w[
      ping model_info list_tags list_components list_materials selection_info plan_tree plan_geometry
      quantity_takeoff measure_tags create_box create_shape create_lines insert_component
      transform_entities set_material set_tag create_tags make_group delete_entities select_entities
      create_room check_model create_scenes check_design export_for_render export_web_walk insert_furniture furnish
      set_view export_png export_file save_model open_model new_model undo run_ruby
    ].freeze

    # Served while a deferred run_ruby is still running (its code may let SketchUp handle events): reading only.
    WHILE_DEFERRED = %w[ping model_info list_tags list_components list_materials selection_info run_ruby].freeze

    def self.dispatch(cmd, params)
      raise ArgumentError, "Unsupported command: #{cmd}. Available commands: #{COMMANDS.join(', ')}" unless COMMANDS.include?(cmd)
      if @deferred && @deferred['state'] == 'running' && !WHILE_DEFERRED.include?(cmd)
        raise ArgumentError, "SketchUp is still running a deferred run_ruby (id #{@deferred['id']}): wait until " \
                             'KhuongDoan::SuMcp.deferred_status shows it done or error.'
      end
      send("cmd_#{cmd}", params)
    end

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------
    def self.model
      Sketchup.active_model
    end

    def self.mm(v)
      v.to_f.mm
    end

    def self.to_mm(v)
      (v.to_f * IN_TO_MM).round(2)
    end

    def self.pt_mm(p)
      [to_mm(p.x), to_mm(p.y), to_mm(p.z)]
    end

    def self.point(arr)
      raise ArgumentError, "Point must be [x,y,z] (mm), got: #{arr.inspect}" unless arr.is_a?(Array) && arr.size >= 2
      Geom::Point3d.new(mm(arr[0]), mm(arr[1]), mm(arr[2] || 0))
    end

    def self.bounds_mm(bb)
      return nil if bb.nil? || bb.empty?
      { 'min' => pt_mm(bb.min), 'max' => pt_mm(bb.max),
        'size' => [to_mm(bb.width), to_mm(bb.height), to_mm(bb.depth)] }
    end

    # Tag as UTF-8 and replace invalid bytes with '?' (e.g. TCVN3/VNI files) so JSON.generate does not fail.
    def self.utf8(s)
      s.to_s.dup.force_encoding('UTF-8').scrub('?')
    end

    # Create the parent folder if missing (e.g. D:/Export/...) before exporting a file.
    def self.ensure_parent_dir(path)
      dir = File.dirname(path.to_s)
      FileUtils.mkdir_p(dir) unless dir.empty? || File.directory?(dir)
    end

    # NFC form of a name (Vietnamese and other accented names can be stored decomposed, NFD, e.g. from macOS).
    def self.nfc(s)
      t = utf8(s)
      t.respond_to?(:unicode_normalize) ? t.unicode_normalize(:nfc) : t
    rescue StandardError, LoadError # unicode_normalize loads its tables on first use
      utf8(s)
    end

    # A tag, material or definition by name: exact first, else the same name in another Unicode form (SketchUp's [] is
    # exact, while its "name is not unique" check is not, so a typed name must find the stored one).
    def self.named(coll, name)
      s = name.to_s
      return nil if s.empty?
      x = coll[s]
      return x if x
      key = nfc(s)
      coll.find { |e| nfc(e.name) == key || (e.respond_to?(:display_name) && nfc(e.display_name) == key) }
    end

    def self.untagged?(layer)
      layer.nil? || layer.name == 'Layer0' || layer == model.layers[0]
    end

    def self.tag_name(layer)
      untagged?(layer) ? 'Untagged' : utf8(layer.name)
    end

    def self.with_operation(name)
      m = model
      m.start_operation("MCP: #{name}", true)
      begin
        r = yield m
        m.commit_operation
        r
      rescue Exception # rubocop:disable Lint/RescueException
        begin
          m.abort_operation
        rescue StandardError
          nil
        end
        raise
      end
    end

    def self.find_entities(params)
      ids = params['entity_ids']
      if ids.nil? || ids.empty?
        sel = model.selection.to_a
        raise ArgumentError, 'No entity_ids given and nothing is selected' if sel.empty?
        return sel
      end
      Array(ids).map do |id|
        e = model.find_entity_by_id(id.to_i)
        raise ArgumentError, "Entity id #{id} not found" if e.nil?
        e
      end
    end

    # Only set the color when the material was just created, or when update_existing is passed explicitly:
    # avoids recoloring an existing material (which may have a texture) on EVERY surface of the model.
    def self.get_material(name, color = nil, update_existing = false)
      return nil if name.nil? || name.to_s.empty?
      mats = model.materials
      mat = named(mats, name)
      created = mat.nil?
      mat = mats.add(nfc(name)) if created
      mat.color = Sketchup::Color.new(color.to_s) if color && !color.to_s.empty? && (created || update_existing)
      mat
    end

    # Tag folders exist from SketchUp 2021.
    def self.folders_supported?
      ls = model.layers
      ls.respond_to?(:add_folder) && ls.respond_to?(:folders)
    end

    # Top-level tag folder of a category. Reuses a folder named exactly `name`, exactly `code`, or starting with
    # "<code> " (so "FL Floor finishes" and "FL San" are the same category); otherwise creates `name`.
    # nil before SketchUp 2021 or without a name.
    def self.tag_folder(code, name)
      return nil if !folders_supported? || name.nil? || name.to_s.empty?
      want = nfc(name)
      c = code.to_s
      f = model.layers.folders.find do |x|
        n = nfc(x.name)
        n == want || (!c.empty? && (n == c || n.start_with?("#{c} ")))
      end
      f || model.layers.add_folder(want)
    end

    def self.to_color(c)
      return nil if c.nil? || (c.respond_to?(:empty?) && c.empty?)
      c.is_a?(Array) ? Sketchup::Color.new(*c.first(3).map(&:to_i)) : Sketchup::Color.new(c.to_s)
    end

    # style = {'color' => [r, g, b] or '#RRGGBB', 'folder' => 'FL Floor finishes', 'folder_code' => 'FL'}, all optional.
    # Returns [color_applied, folder_applied].
    def self.style_tag(tag, style)
      return [false, false] unless style.is_a?(Hash)
      color_done = false
      folder_done = false
      col = to_color(style['color'])
      if col && tag.respond_to?(:color=)
        tag.color = col
        color_done = true
      end
      f = tag_folder(style['folder_code'], style['folder'])
      if f
        f.add_layer(tag) unless tag.respond_to?(:folder) && tag.folder == f
        folder_done = true
      end
      [color_done, folder_done]
    end

    # A missing tag is created; `style` (folder/color) is only applied to a tag created here, never to an existing one.
    def self.get_tag(name, style = nil)
      return nil if name.nil? || name.to_s.empty?
      tag = named(model.layers, name)
      return tag if tag
      tag = model.layers.add(nfc(name))
      style_tag(tag, style)
      tag
    end

    def self.apply_common(ent, params)
      ent.name = params['name'].to_s if params['name'] && ent.respond_to?(:name=)
      tag = get_tag(params['tag'], params['tag_style'])
      ent.layer = tag if tag
      mat = get_material(params['material'], params['color'])
      ent.material = mat if mat
      ent
    end

    def self.material_existed?(p)
      !p['material'].to_s.empty? && !named(model.materials, p['material']).nil?
    end

    # Result of create_*: adds a note when color was ignored because the material already exists.
    def self.create_result(ent, p, existed)
      s = entity_summary(ent)
      if existed && p['color'] && !p['color'].to_s.empty?
        s['note'] = "Material '#{utf8(p['material'])}' already exists, its color was kept; to recolor the material itself " \
                    'use set_material with update_existing=true.'
      end
      s
    end

    def self.entity_summary(e)
      h = { 'id' => e.entityID, 'type' => e.typename }
      h['persistent_id'] = e.persistent_id if e.respond_to?(:persistent_id)
      h['tag'] = tag_name(e.layer) if e.respond_to?(:layer)
      if e.respond_to?(:material)
        h['material'] = e.material ? utf8(e.material.display_name) : nil
      end
      h['hidden'] = e.hidden? if e.respond_to?(:hidden?)
      case e
      when Sketchup::Group
        h['name'] = utf8(e.name)
        h['bounds_mm'] = bounds_mm(e.bounds)
        v = e.volume
        h['volume_m3'] = (v * IN3_TO_M3).round(6) if v && v > 0
      when Sketchup::ComponentInstance
        h['name'] = utf8(e.name)
        h['definition'] = utf8(e.definition.name)
        h['bounds_mm'] = bounds_mm(e.bounds)
        v = e.volume
        h['volume_m3'] = (v * IN3_TO_M3).round(6) if v && v > 0
      when Sketchup::Face
        h['area_m2'] = (e.area * IN2_TO_M2).round(6)
        h['normal'] = e.normal.to_a.map { |c| c.round(4) }
      when Sketchup::Edge
        h['length_mm'] = to_mm(e.length)
      end
      h
    end

    # ------------------------------------------------------------------
    # Read / statistics commands
    # ------------------------------------------------------------------
    def self.cmd_ping(_p)
      r = { 'bridge' => VERSION, 'sketchup' => Sketchup.version, 'ruby' => RUBY_VERSION,
            'port' => PORT, 'model' => utf8(model.title), 'access_token' => @token ? true : false, 'run_ruby' => ruby_on? }
      r['deferred'] = { 'id' => @deferred['id'], 'state' => @deferred['state'] } if @deferred
      r
    end

    def self.cmd_model_info(_p)
      m = model
      ents = m.entities
      unit_names = %w[inch feet mm cm m yard]
      unit_idx = m.options['UnitsOptions']['LengthUnit'] rescue nil
      {
        'title' => utf8(m.title),
        'path' => utf8(m.path),
        'modified' => m.modified?,
        'length_unit' => unit_idx ? unit_names[unit_idx] : nil,
        'bounds_mm' => bounds_mm(m.bounds),
        'top_level' => {
          'total' => ents.size,
          'groups' => ents.grep(Sketchup::Group).size,
          'components' => ents.grep(Sketchup::ComponentInstance).size,
          'faces' => ents.grep(Sketchup::Face).size,
          'edges' => ents.grep(Sketchup::Edge).size
        },
        'tags' => m.layers.size,
        'materials' => m.materials.size,
        'definitions' => m.definitions.reject { |d| d.group? || d.image? }.size,
        'selection' => m.selection.size,
        'scenes' => m.pages.map { |pg| utf8(pg.name) }
      }
    end

    def self.cmd_list_tags(_p)
      counts = Hash.new(0)
      model.definitions.each do |d|
        next if d.image?
        d.entities.each { |e| counts[e.layer] += 1 if e.respond_to?(:layer) }
      end
      model.entities.each { |e| counts[e.layer] += 1 if e.respond_to?(:layer) }
      model.layers.map do |l|
        h = { 'name' => tag_name(l), 'visible' => l.visible?, 'entity_count' => counts[l],
              'color' => l.color ? l.color.to_a[0, 3] : nil }
        h['folder'] = utf8(l.folder.name) if l.respond_to?(:folder) && l.folder
        h
      end
    end

    def self.cmd_list_components(p)
      include_groups = p['include_groups'] ? true : false
      defs = model.definitions.reject { |d| d.image? || (d.group? && !include_groups) }
      defs.map do |d|
        { 'name' => utf8(d.name), 'is_group' => d.group?, 'description' => utf8(d.description),
          'instances' => d.count_used_instances, 'bounds_mm' => bounds_mm(d.bounds) }
      end.sort_by { |h| -h['instances'] }
    end

    def self.cmd_list_materials(_p)
      model.materials.map do |m|
        { 'name' => utf8(m.name), 'display_name' => utf8(m.display_name),
          'color' => m.color.to_a[0, 3], 'alpha' => m.alpha,
          'texture' => m.texture ? utf8(File.basename(m.texture.filename.to_s)) : nil }
      end
    end

    def self.cmd_selection_info(p)
      limit = [(p['limit'] || 200).to_i, 0].max
      sel = model.selection.to_a
      { 'count' => sel.size, 'items' => sel.first(limit).map { |e| entity_summary(e) } }
    end

    # ------------------------------------------------------------------
    # plan_symbols: the instance tree and the meshes of the model, read only. The server finds the pieces of
    # furniture in the tree and draws their 2D symbols; nothing is changed in the model and no Undo step is made.
    # ------------------------------------------------------------------
    # Axes (with the scale) and origin in mm: [xx,xy,xz, yx,yy,yz, zx,zy,zz, ox,oy,oz].
    def self.plan_matrix(tr)
      a = tr.to_a
      w = a[15].to_f
      w = 1.0 if w.abs < 1e-12
      ax = [a[0], a[1], a[2], a[4], a[5], a[6], a[8], a[9], a[10]].map { |v| (v / w).round(7) }
      ax + [a[12], a[13], a[14]].map { |v| (v / w * IN_TO_MM).round(3) }
    end

    def self.plan_definition(e)
      e.respond_to?(:definition) ? e.definition : e.entities.parent
    end

    def self.plan_kid(e, tr, ctx, visit)
      mat = e.respond_to?(:material) ? e.material : nil
      { 'id' => e.entityID, 'def' => visit.call(plan_definition(e)), 'name' => utf8(e.name), 'tag' => tag_name(e.layer),
        'mat' => mat ? utf8(mat.display_name) : nil, 'hid' => mt_visible?(e, ctx) ? false : true, 't' => plan_matrix(tr) }
    end

    # Says when something in the model changed, so that a second call can use the tree of the first one.
    # (made on demand: the offline tests have no observers)
    def self.plan_watch(m)
      return false unless defined?(Sketchup::ModelObserver) && m.respond_to?(:add_observer)
      unless defined?(PlanWatch)
        const_set(:PlanWatch, Class.new(Sketchup::ModelObserver) do
          %w[onTransactionStart onTransactionCommit onTransactionUndo onTransactionRedo onTransactionAbort onTransactionEmpty
             onEraseAll onExplode onPlaceComponent onDeleteModel onActivePathChanged onAfterComponentSaveAs].each do |name|
            define_method(name) { |*_args| KhuongDoan::SuMcp.plan_forget }
          end
        end)
      end
      @plan_observer ||= PlanWatch.new
      m.remove_observer(@plan_observer)
      m.add_observer(@plan_observer)
      plan_watch_views
      true
    end

    # A scene can show and hide things without any transaction; another model can come to the front.
    def self.plan_watch_views
      return if @plan_views
      @plan_views = true
      if defined?(Sketchup::Pages) && Sketchup::Pages.respond_to?(:add_frame_change_observer)
        seen = Object.new
        def seen.frameChange(*_args)
          KhuongDoan::SuMcp.plan_forget
        end
        Sketchup::Pages.add_frame_change_observer(seen)
      end
      return unless defined?(Sketchup::AppObserver) && Sketchup.respond_to?(:add_observer)
      app = Class.new(Sketchup::AppObserver) do
        %w[onNewModel onOpenModel onActivateModel].each { |name| define_method(name) { |*_args| KhuongDoan::SuMcp.plan_forget } }
      end
      @plan_app = app.new
      Sketchup.add_observer(@plan_app)
    end

    # Inside an open group or component SketchUp gives the places of its entities in model coordinates: what is read then is wrong.
    def self.closed_model!
      m = model
      return unless m.respond_to?(:active_path) && m.active_path && !m.active_path.empty?
      raise ArgumentError, 'A group or component is open for editing in SketchUp: close it (click outside it) and call again'
    end

    def self.plan_forget
      @plan_tree = nil
      @plan_kept = nil
    end

    # What the tree depends on and no transaction may tell: another file, another scene, tags switched on or off, things
    # hidden or shown, other contents.
    def self.plan_state(m, ctx)
      page = m.respond_to?(:pages) && m.pages.respond_to?(:selected_page) ? m.pages.selected_page : nil
      [m.object_id, m.path, ctx['hidden'], m.entities.size, page ? page.name : nil, m.layers.map { |l| [l.name, layer_shown?(l, ctx)] },
       m.definitions.map do |d|
         [d.entityID, d.name, d.entities.size, d.respond_to?(:instances) ? d.instances.map { |e| [e.entityID, e.hidden?] } : nil]
       end].hash
    end

    # SketchUp keeps a Ruby object for every entity that was touched, and a collection walks all of them: with some
    # millions of edges Ruby spends more time collecting than reading. Here it collects now and then instead.
    def self.plan_sparing
      off = GC.disable
      @plan_work = 0
      yield
    ensure
      GC.enable unless off
    end

    def self.plan_rest(n)
      @plan_work = (@plan_work || 0) + n
      return if @plan_work < 400_000
      @plan_work = 0
      off = GC.enable
      GC.start(:full_mark => false)
      GC.disable if off
    end

    # The faces, edges and children of a definition that are shown, each read once.
    def self.plan_own(d, ctx)
      faces = []
      edges = []
      kids = []
      hid = {}.compare_by_identity
      d.entities.each do |e|
        if e.is_a?(Sketchup::Edge)
          edges << e if ctx['hidden'] || layer_shown?(e.layer, ctx)
        elsif e.is_a?(Sketchup::Face)
          if mt_visible?(e, ctx)
            faces << e
          else
            hid[e] = true
          end
        elsif mt_container?(e)
          kids << e
        end
      end
      # the edges of hidden faces only are left out; without hidden faces there is nothing to ask the edges
      unless hid.empty?
        edges = edges.reject do |e|
          around = e.faces
          !around.empty? && around.all? { |f| hid[f] }
        end
      end
      [faces, edges, kids]
    end

    # One definition: { nf, ne, ob = the box of its edges, m = the moments of its edge ends (for "the same shape" without
    # the mesh), k = a mark that changes with the mesh, kids } and, when the block says so (it gets the mark), its mesh.
    # Every vertex is read once, and with to_a: arithmetic on the Length of a point is many times slower.
    def self.plan_read(d, ctx)
      own, lines, kids = plan_own(d, ctx)
      plan_rest(own.size + lines.size)
      seen = {}.compare_by_identity
      pts = []
      ends = []
      edges = []
      mark = 7
      lines.each do |e|
        v = e.start
        i = seen[v]
        unless i
          i = seen[v] = ends.size
          ends << 0
          q = v.position.to_a
          pts << (q[0].to_f * IN_TO_MM).round(2) << (q[1].to_f * IN_TO_MM).round(2) << (q[2].to_f * IN_TO_MM).round(2)
        end
        v = e.end
        j = seen[v]
        unless j
          j = seen[v] = ends.size
          ends << 0
          q = v.position.to_a
          pts << (q[0].to_f * IN_TO_MM).round(2) << (q[1].to_f * IN_TO_MM).round(2) << (q[2].to_f * IN_TO_MM).round(2)
        end
        ends[i] += 1
        ends[j] += 1
        flag = (e.soft? ? 1 : 0) | (e.smooth? ? 2 : 0) | (e.hidden? ? 4 : 0)
        edges << i << j << flag << -1 << -1
        mark = (mark * 31 + i * 8 + j * 64 + flag) & 0xFFFFFFFFFFF
      end
      m0 = m1 = m2 = m3 = m4 = m5 = m6 = m7 = m8 = m9 = 0.0
      x0 = y0 = z0 = Float::INFINITY
      x1 = y1 = z1 = -Float::INFINITY
      k = 0
      ends.each do |n|
        x = pts[k]
        y = pts[k + 1]
        z = pts[k + 2]
        k += 3
        x0 = x if x < x0
        x1 = x if x > x1
        y0 = y if y < y0
        y1 = y if y > y1
        z0 = z if z < z0
        z1 = z if z > z1
        nx = n * x
        ny = n * y
        nz = n * z
        m0 += n
        m1 += nx
        m2 += ny
        m3 += nz
        m4 += nx * x
        m5 += nx * y
        m6 += nx * z
        m7 += ny * y
        m8 += ny * z
        m9 += nz * z
        mark = (mark * 31 + ((x + 1009.37 * y + 10_177.13 * z) * 100).round) & 0xFFFFFFFFFFF
      end
      own.each do |f|
        q = f.plane
        mark = (mark * 31 + ((q[0].to_f + 2.7 * q[1].to_f + 5.3 * q[2].to_f + 11.9 * q[3].to_f) * 1000).round) & 0xFFFFFFFFFFF
      end
      # a door or window glued to a face cuts an opening that is no edge of the face: it moves with the component
      kids.each do |e|
        next unless e.respond_to?(:glued_to) && e.glued_to
        mark = (mark * 31 + plan_definition(e).entityID) & 0xFFFFFFFFFFF
        plan_matrix(e.transformation).each { |v| mark = (mark * 31 + (v * 100).round) & 0xFFFFFFFFFFF }
      end
      mark = mark.to_s(36)
      row = { 'nf' => own.size, 'ne' => lines.size, 'ob' => ends.empty? ? nil : [x0, y0, z0, x1, y1, z1],
              'm' => [m0, m1, m2, m3, m4, m5, m6, m7, m8, m9].map { |v| v.round(3) }, 'k' => mark }
      return [row, kids, nil] unless yield(mark)
      tris = []
      counts = []
      fidx = {}.compare_by_identity
      own.each do |f|
        fidx[f] = counts.size
        idx = f.vertices.map do |v|
          i = seen[v]
          unless i
            i = seen[v] = pts.size / 3
            q = v.position.to_a
            pts << (q[0].to_f * IN_TO_MM).round(2) << (q[1].to_f * IN_TO_MM).round(2) << (q[2].to_f * IN_TO_MM).round(2)
          end
          i
        end
        if idx.size == 3 && kids.empty? # most faces of imported furniture: the face is its triangle
          tris << idx[0] << idx[1] << idx[2]
          counts << 1
        else
          own_tris = (idx.size < 6 && plan_fan(idx, pts, f.area.to_f * IN_TO_MM * IN_TO_MM)) || plan_face_mesh(f, idx, pts)
          tris.concat(own_tris)
          counts << own_tris.size / 3
        end
      end
      k = 3
      lines.each do |e|
        around = e.faces
        unless around.empty?
          p = fidx[around[0]]
          q = around[1] && fidx[around[1]]
          p, q = around.map { |f| fidx[f] }.compact if p.nil? || q.nil? || around.size > 2
          edges[k] = p if p
          edges[k + 1] = q if q
        end
        k += 5
      end
      [row, kids, { 'p' => pts, 't' => tris, 'f' => counts, 'e' => edges, 'k' => mark }]
    end

    # The triangles of a face with 3 to 5 corners that has no corner turning inwards, else nil. Several times faster than
    # Face#mesh, and boxes are made of such faces. area: a component glued to the face (a door in a wall) may cut an
    # opening that is no loop of the face; only the area of the face tells.
    def self.plan_fan(idx, pts, area)
      ps = idx.map { |i| pts[i * 3, 3] }
      n = ps.size
      turns = Array.new(n) do |i|
        a = ps[i - 1]
        b = ps[i]
        c = ps[(i + 1) % n]
        ux = b[0] - a[0]
        uy = b[1] - a[1]
        uz = b[2] - a[2]
        vx = c[0] - b[0]
        vy = c[1] - b[1]
        vz = c[2] - b[2]
        [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx]
      end
      big = turns.max_by { |t| t[0] * t[0] + t[1] * t[1] + t[2] * t[2] }
      bb = big[0] * big[0] + big[1] * big[1] + big[2] * big[2]
      return nil if bb < 1e-6
      # each corner turns the same way, or is straight
      return nil unless turns.all? { |t| t[0] * big[0] + t[1] * big[1] + t[2] * big[2] >= -1e-6 * bb }
      sum = [0, 1, 2].map { |k| turns_of_fan(ps, k) }
      return nil if (Math.sqrt(sum[0] * sum[0] + sum[1] * sum[1] + sum[2] * sum[2]) / 2.0 - area).abs > 1.0 + 1e-3 * area
      out = []
      (1..n - 2).each { |i| out << idx[0] << idx[i] << idx[i + 1] }
      out
    end

    # Component k of twice the area vector of a polygon.
    def self.turns_of_fan(ps, k)
      a = (k + 1) % 3
      b = (k + 2) % 3
      o = ps[0]
      s = 0.0
      (1..ps.size - 2).each do |i|
        p = ps[i]
        q = ps[i + 1]
        s += (p[a] - o[a]) * (q[b] - o[b]) - (p[b] - o[b]) * (q[a] - o[a])
      end
      s
    end

    def self.plan_face_mesh(f, idx, pts)
      at = {}
      idx.each { |i| at[pts[i * 3, 3]] ||= i }
      mesh = f.mesh(0)
      out = []
      (1..mesh.count_polygons).each do |k|
        tri = mesh.polygon_points_at(k)
        next unless tri && tri.size == 3
        tri.each do |q|
          key = q.to_a.map { |c| (c.to_f * IN_TO_MM).round(2) }
          i = at[key]
          unless i
            i = at[key] = pts.size / 3
            pts.concat(key)
          end
          out << i
        end
      end
      out
    end

    # Each definition once (plan_read) with its children. mesh: also read the meshes, kept for the plan_geometry calls
    # that follow, but for the ones the server has already (have: "ref:mark").
    def self.cmd_plan_tree(p)
      m = model
      closed_model!
      ctx = { 'shown' => {}, 'hidden' => p['include_hidden'] ? true : false }
      scope = nil
      if p['selection']
        scope = m.selection.to_a.select { |e| mt_container?(e) }.map(&:entityID)
        raise ArgumentError, 'No group or component is selected in SketchUp' if scope.empty?
      elsif p['entity_ids'] && !p['entity_ids'].empty?
        scope = Array(p['entity_ids']).map(&:to_i)
      end
      state = plan_state(m, ctx)
      # always the whole model: the server finds the entities asked for in it, each at its place (also inside other groups)
      unless @plan_tree && @plan_tree[0] == state
        plan_forget
        have = Hash[Array(p['have']).map { |x| [x, true] }]
        kept = {}
        tree = plan_sparing { plan_whole(m, ctx, p['mesh'] ? true : false, have, kept) }
        @plan_kept = [ctx['hidden'], kept] unless kept.empty?
        @plan_tree = [state, tree] if plan_watch(m)
        # the server fetches the meshes right away; what it did not take is not held for long
        mine = @plan_kept
        UI.start_timer(300, false) { @plan_kept = nil if @plan_kept.equal?(mine) } if mine && defined?(UI) && UI.respond_to?(:start_timer)
        return tree.merge('scope' => scope)
      end
      @plan_tree[1].merge('scope' => scope)
    end

    def self.plan_whole(m, ctx, mesh, have, kept)
      defs = []
      index = {}
      faces = 0
      visit = nil
      visit = lambda do |d|
        key = d.entityID
        return index[key] if index.key?(key)
        i = defs.size
        index[key] = i
        defs << nil
        row, kids, geo = plan_read(d, ctx) { |mark| mesh && !have["#{key}:#{mark}"] }
        kept[key] = geo if geo
        faces += row['nf']
        defs[i] = { 'ref' => key, 'name' => utf8(d.name), 'group' => d.group? ? true : false }.merge(row)
        defs[i]['kids'] = kids.map { |e| plan_kid(e, e.transformation, ctx, visit) }
        i
      end
      # the model itself, read like a definition (ref 0): what is drawn outside any group is often the walls
      top, kids, geo = plan_read(m, ctx) { |mark| mesh && !have["0:#{mark}"] }
      kept[0] = geo if geo
      roots = kids.map { |e| plan_kid(e, e.transformation, ctx, visit) }
      { 'model' => utf8(m.title), 'unit' => 'mm', 'defs' => defs, 'roots' => roots, 'loose_faces' => top['nf'], 'faces' => faces,
        'top' => { 'ref' => 0 }.merge(top),
        'materials' => m.materials.map { |x| utf8(x.display_name) }, 'tags' => m.layers.map { |l| utf8(l.name) } }
    end

    # The mesh of the definitions asked for (by the "ref" of plan_tree), in their own coordinates, mm:
    # p points, t triangles (3 point numbers each), f triangles per face, e edges [a, b, flags, face, face]
    # (flags: 1 soft, 2 smooth, 4 hidden; face -1 = none), k its mark (another one than in the tree: the model changed since).
    def self.cmd_plan_geometry(p)
      closed_model!
      refs = Array(p['defs']).map(&:to_i)
      raise ArgumentError, 'defs: the "ref" numbers of plan_tree' if refs.empty?
      ctx = { 'shown' => {}, 'hidden' => p['include_hidden'] ? true : false }
      kept = @plan_kept && @plan_kept[0] == ctx['hidden'] ? @plan_kept[1] : {}
      by = nil
      out = {}
      plan_sparing do
        refs.each do |ref|
          geo = kept.delete(ref)
          unless geo
            unless by
              by = { 0 => model }
              model.definitions.each { |d| by[d.entityID] = d }
            end
            d = by[ref]
            raise ArgumentError, "Definition #{ref} not found: the model changed, read the tree again" unless d
            geo = plan_read(d, ctx) { true }[2]
          end
          out[ref.to_s] = geo
        end
      end
      { 'geo' => out }
    end

    # Quantity takeoff: walks the whole model recursively, sums face area (m2),
    # edge length (m), solid volume (m3) and counts components per tag or material.
    # "Untagged" tag / no material is inherited from the parent group/component.
    def self.cmd_quantity_takeoff(p)
      by = (p['group_by'] || 'tag').to_s
      raise ArgumentError, 'group_by must be "tag" or "material"' unless %w[tag material].include?(by)
      include_hidden = p['include_hidden'] ? true : false
      only_selection = p['selection_only'] ? true : false
      stats = Hash.new do |h, k|
        h[k] = { 'face_area_m2' => 0.0, 'faces' => 0, 'edge_length_m' => 0.0,
                 'solid_volume_m3' => 0.0, 'solids' => 0, 'instances' => Hash.new(0) }
      end
      roots = only_selection ? model.selection.to_a : model.entities.to_a
      @qt_ctx = { 'shown' => {} } # tag visibility, including hidden tag folders
      walk(roots, IDENTITY, 'Untagged', nil, include_hidden, by, stats)
      out = {}
      stats.each do |k, s|
        out[k] = {
          'face_area_m2' => s['face_area_m2'].round(4),
          'faces' => s['faces'],
          'edge_length_m' => s['edge_length_m'].round(4),
          'solid_volume_m3' => s['solid_volume_m3'].round(6),
          'solids' => s['solids'],
          'instances' => s['instances']
        }
      end
      { 'group_by' => by, 'groups' => out,
        'note' => 'face_area_m2 = total area of ALL faces (each face counted once): a solid includes its top, bottom and side faces, ' \
                  'so this is NOT floor area. Floor area = sum of upward-facing horizontal faces (use run_ruby if needed). ' \
                  'Volume is only computed for groups/components that are solids.' }
    end

    IDENTITY = Geom::Transformation.new

    def self.walk(ents, tr, tag, mat, include_hidden, by, stats)
      ents.each do |e|
        next unless e.is_a?(Sketchup::Drawingelement)
        next if !include_hidden && (e.hidden? || !layer_shown?(e.layer, @qt_ctx))
        etag = untagged?(e.layer) ? tag : utf8(e.layer.name)
        emat = e.respond_to?(:material) && e.material ? utf8(e.material.display_name) : mat
        key = by == 'tag' ? etag : (emat || '(no material)')
        case e
        when Sketchup::Face
          stats[key]['face_area_m2'] += e.area(tr) * IN2_TO_M2
          stats[key]['faces'] += 1
        when Sketchup::Edge
          a = e.start.position.transform(tr)
          b = e.end.position.transform(tr)
          stats[key]['edge_length_m'] += a.distance(b) * IN_TO_MM / 1000.0
        when Sketchup::Group, Sketchup::ComponentInstance
          dname = e.is_a?(Sketchup::Group) ? "[Group] #{utf8(e.name)}" : utf8(e.definition.name)
          stats[key]['instances'][dname] += 1
          v = e.volume
          if v && v > 0
            stats[key]['solid_volume_m3'] += v * IN3_TO_M3
            stats[key]['solids'] += 1
          end
          walk(e.definition.entities, tr * e.transformation, etag, emat, include_hidden, by, stats)
        end
      end
    end

    # ------------------------------------------------------------------
    # measure_tags: per-tag measurements for an interior bill of quantities. The MCP server picks the unit
    # of each row from its tag standard (FL floor -> plan area, WL wall -> wall area, SK skirting -> length...).
    # Read only. Faces are split into PIECES (faces with the same tag in one group/component that share edges)
    # and each piece is measured in its own frame, taken from its largest face (so a wall drawn at an angle
    # inside a group is measured like a straight one). Per tag:
    #   plan_area  - floors/ceilings: a thin board (also sloped) counts one of its two big sides; any other piece
    #                its non-vertical faces at their real area, halved when it is closed;
    #   sheet_area - THIN pieces (thickness <= thin_ratio x their smaller in-plane size, and <= max_thickness):
    #                area of one side (the smaller side when they differ, so an opening cut in one face only is
    #                deducted); a wall that turns (curved, segmented, an L), drawn as a solid: one of its long sides
    #                (mt_ribbon), else half its vertical faces;
    #   wall_area  - sheet_area of the thin pieces that stand upright (walls, partitions, glass, cladding);
    #   side_area  - total area of vertical faces;
    #   length     - a straight run: its longest size; a run around a room made with Follow Me: its swept
    #                length. Parallel overlapping parts of one object (a board and its cap) count once;
    #   elevation  - per object: width x height in its own axes (curtains, wardrobe fronts);
    #   count      - objects: outermost group/component carrying the tag, by definition name (items);
    #   volume     - solid objects (inside a non-solid one: its solid parts), with the parents' scaling.
    # Inside an object with a standard tag (code like FL-01), faces and nested objects without a code tag
    # belong to it: only nested objects with their own code tag start another line.
    # Rooms: a NAMED group/component WITHOUT a tag that is not part of an item is a room, e.g. "Living room";
    # a named group that only holds rooms is a level ("Level 2 / Bedroom 1"). A group whose tag has no code but
    # which holds tagged objects (e.g. a "Level 1" tag) is a container too. An object outside any room takes
    # its room from its own name "<code> <room> - <location>". Geometry in no tagged object is reported in
    # 'untagged'. Hidden objects and tags (also hidden tag folders) are skipped unless include_hidden, and
    # reported in 'hidden'.
    # ------------------------------------------------------------------
    FLAT_TOL = 0.5 / 25.4 # 0.5 mm in inches
    RUN_GAP  = 150 / 25.4 # parts of one skirting/cornice run lie within 150 mm of each other

    # "FL-01 Floor" -> ['FL', 'FL-01'];  "LT Lighting" -> ['LT', nil];  "Walls" -> [nil, nil]
    def self.tag_code(name)
      m = name.to_s.strip.match(/\A([A-Za-z]{2,3})(?:[-_ ]?(\d{1,3}))?(?=[\s\-_.:]|\z)/)
      return [nil, nil] unless m
      code = m[1].upcase
      [code, m[2] ? "#{code}-#{m[2].rjust(2, '0')}" : nil]
    end

    # Length of each local axis after the transformation (SketchUp keeps a uniform scale in element 15).
    def self.axis_scales(tr)
      a = tr.to_a
      w = a[15].to_f
      w = 1.0 if w.abs < 1e-12
      [Math.sqrt(a[0]**2 + a[1]**2 + a[2]**2) / w.abs,
       Math.sqrt(a[4]**2 + a[5]**2 + a[6]**2) / w.abs,
       Math.sqrt(a[8]**2 + a[9]**2 + a[10]**2) / w.abs]
    end

    # Volume scale factor of a transformation (determinant of its linear part).
    def self.volume_scale(tr)
      a = tr.to_a
      w = a[15].to_f
      w = 1.0 if w.abs < 1e-12
      det = a[0] * (a[5] * a[10] - a[9] * a[6]) - a[4] * (a[1] * a[10] - a[9] * a[2]) + a[8] * (a[1] * a[6] - a[5] * a[2])
      (det / (w**3)).abs
    end

    def self.dot(a, b)
      a.x * b.x + a.y * b.y + a.z * b.z
    end

    # Unit normal of a face in world coordinates (Newell's method on the transformed outer loop: exact for
    # any scaling or mirroring). pos = cache of transformed vertex positions.
    def self.world_normal(f, tr, pos)
      pts = f.outer_loop.vertices.map { |v| pos[v] ||= v.position.transform(tr) }
      nx = ny = nz = 0.0
      pts.each_with_index do |p, i|
        q = pts[(i + 1) % pts.size]
        nx += (p.y - q.y) * (p.z + q.z)
        ny += (p.z - q.z) * (p.x + q.x)
        nz += (p.x - q.x) * (p.y + q.y)
      end
      v = Geom::Vector3d.new(nx, ny, nz)
      v.length > 0 ? v.normalize : Geom::Vector3d.new(0, 0, 1)
    end

    # Tag shown? Also checks its tag folders (SketchUp 2021+).
    def self.layer_shown?(l, ctx)
      c = ctx['shown']
      return c[l] if c.key?(l)
      ok = l.visible?
      f = ok && l.respond_to?(:folder) ? l.folder : nil
      while ok && f
        ok = false if f.respond_to?(:visible?) && !f.visible?
        f = f.respond_to?(:folder) ? f.folder : nil
      end
      c[l] = ok
    end

    # The state of one takeoff (also built by the offline tests of the measuring engine).
    def self.mt_ctx(p, ratio, max_t)
      { 'hidden' => p['include_hidden'] ? true : false, 'ratio' => ratio, 'max_t' => max_t.mm, 'rows' => {},
        'codes' => {}, 'exclude' => Array(p['exclude_codes']).map { |c| c.to_s.upcase }, 'excluded' => Hash.new(0),
        'untagged' => {}, 'skipped' => {}, 'shown' => {}, 'wrap' => {}, 'holds' => {}, 'pure' => {}, 'runs' => {},
        # openings smaller than this (m2) are reported as "small": the server keeps them in the quantity
        'min_ded' => [p['min_deduction_m2'].to_f, 0.0].max, 'detail' => p['detail'] ? true : false,
        # codes measured as surfaces (nil = every tag); codes of the doors and windows looked for in uncut walls
        'real_codes' => p['real_codes'].is_a?(Array) ? p['real_codes'].map { |c| c.to_s.upcase } : nil,
        'open_codes' => Array(p['opening_codes']).map { |c| c.to_s.upcase },
        'rays' => 0, 'boxes' => {}, 'held' => {}, 'walls' => [], 'doors' => [], 'room_recs' => {},
        'room_groups' => [], 'capped' => {} }
    end

    def self.cmd_measure_tags(p)
      ratio = p['thin_ratio'].to_f
      ratio = 0.5 unless ratio > 0 && ratio < 1
      max_t = p['max_thickness_mm'].to_f
      max_t = 600.0 unless max_t > 0
      ctx = mt_ctx(p, ratio, max_t)
      sel = p['selection_only'] ? true : false
      roots = sel ? model.selection.to_a : model.entities.to_a
      raise ArgumentError, 'selection_only=true but nothing is selected' if sel && roots.empty?
      tr = IDENTITY
      key = nil
      room = ''
      counted = []
      if sel && model.respond_to?(:active_path) && model.active_path
        # the selection is inside an open group: start from the tag and room of the groups around it
        tr = model.edit_transform
        model.active_path.each do |inst|
          ekey = mt_key(inst, key, ctx)
          nm = utf8(inst.name).strip
          if ekey == 'Untagged'
            room = room.empty? ? nm : "#{room} / #{nm}" unless nm.empty?
          elsif key.nil? && mt_code(ekey, ctx).nil?
            room = room.empty? ? nm : "#{room} / #{nm}" unless nm.empty?
          else
            counted += [ekey] unless counted.include?(ekey)
            key = ekey
          end
        end
      end
      mt_walk(roots, tr, key, counted, ctx, nil, room, nil, false, nil, true)
      mt_finish_runs(ctx)
      mt_uncut(ctx)
      # rooms of one name: several groups that are one room, and rooms in different places
      same, split = mt_room_names(ctx)
      # rows are kept per [tag, room]; the per-tag rows add up the rooms
      per_tag = {}
      ctx['rows'].each { |(tag, _room), a| mt_merge(per_tag[tag] ||= mt_new, a) }
      ctx['capped']['pieces'] = true if per_tag.values.any? { |a| a['pieces'].size >= 300 }
      order = lambda { |k| [k == 'Untagged' ? 1 : 0, k] }
      r = { 'tags' => per_tag.keys.sort_by(&order).map { |k| mt_out(per_tag[k]).merge('tag' => k) },
            'untagged' => ctx['untagged'].values, 'hidden' => ctx['skipped'].values, 'excluded' => ctx['excluded'],
            'thin_ratio' => ratio, 'max_thickness_mm' => max_t, 'selection_only' => sel,
            'min_deduction_m2' => ctx['min_ded'], 'exposure_tests' => [ctx['rays'], MAX_RAYS].min,
            'exposure_tests_skipped' => [ctx['rays'] - MAX_RAYS, 0].max,
            'duplicate_rooms' => same, 'split_rooms' => split,
            # lists that were cut short: doors (2000), walls (5000) for the uncut-wall check, pieces (300 per row)
            'capped' => ctx['capped'].keys,
            # what create_room worked out for the rooms it built (a cross-check for the measured quantities)
            'room_records' => ctx['room_recs'].map { |name, q| q.merge('room' => name) } }
      if p['by_room']
        r['rooms'] = ctx['rows'].keys.sort_by { |(t, rm)| [rm, order.call(t)] }.map do |(t, rm)|
          mt_out(ctx['rows'][[t, rm]]).merge('tag' => t, 'room' => rm)
        end
      end
      r
    end

    MT_AREAS = %w[plan sheet wall side length elev volume up down rise_up rise_down box_low box_tall reveal
                  op_a op_sa ow_a ow_sa os_a os_sa].freeze
    MT_SUMS = (MT_AREAS + %w[count not_solid loose_faces op_n op_sn ow_n ow_sn os_n os_sn overlap_n uncut_n]).freeze
    MT_LISTS = %w[not_thin not_upright uneven not_straight wrapped overlap uncut].freeze

    def self.mt_new
      h = { 'items' => Hash.new(0), 'nested' => Hash.new(0), 'ids' => [], 'pieces' => [] }
      MT_LISTS.each { |k| h[k] = [] }
      MT_SUMS.each { |k| h[k] = 0 }
      MT_AREAS.each { |k| h[k] = 0.0 }
      h
    end

    def self.mt_merge(to, a)
      MT_SUMS.each { |k| to[k] += a[k] }
      a['items'].each { |n, c| to['items'][n] += c }
      a['nested'].each { |n, c| to['nested'][n] += c }
      MT_LISTS.each { |k| to[k] = (to[k] + a[k]).first(10) }
      to['ids'] = (to['ids'] + a['ids']).first(50)
      to['pieces'] = (to['pieces'] + a['pieces']).first(300)
      to
    end

    def self.mt_out(a)
      top = lambda { |h| h.sort_by { |n, c| [-c, n] }.first(30).to_h }
      { 'count' => a['count'], 'items' => top.call(a['items']), 'nested_components' => top.call(a['nested']),
        'plan_area_m2' => a['plan'].round(4), 'sheet_area_m2' => a['sheet'].round(4), 'wall_area_m2' => a['wall'].round(4),
        'side_area_m2' => a['side'].round(4), 'length_m' => a['length'].round(4),
        'elevation_area_m2' => a['elev'].round(4), 'volume_m3' => a['volume'].round(6),
        'not_solid' => a['not_solid'], 'not_thin' => a['not_thin'], 'not_upright' => a['not_upright'],
        'uneven_sides' => a['uneven'], 'not_straight' => a['not_straight'], 'loose_faces' => a['loose_faces'],
        'ids' => a['ids'],
        # real surfaces: faces looking up / down (board edges left out), the vertical faces between two levels of the
        # upper / lower side, exposed sides (up to 400 mm high / taller), returns and reveals of upright pieces
        'up_area_m2' => a['up'].round(4), 'down_area_m2' => a['down'].round(4),
        'rise_up_m2' => a['rise_up'].round(4), 'rise_down_m2' => a['rise_down'].round(4),
        'sides_low_m2' => a['box_low'].round(4), 'sides_tall_m2' => a['box_tall'].round(4), 'reveal_m2' => a['reveal'].round(4),
        # openings found in the pieces behind each area (all of them, and the ones under min_deduction_m2)
        'openings' => { 'plan' => mt_open(a, 'op'), 'wall' => mt_open(a, 'ow'), 'sheet' => mt_open(a, 'os') },
        'wrapped' => a['wrapped'], 'overlaps' => a['overlap'], 'overlap_n' => a['overlap_n'],
        'uncut' => a['uncut'], 'uncut_n' => a['uncut_n'] }.merge(a['pieces'].empty? ? {} : { 'pieces' => a['pieces'] })
    end

    def self.mt_open(a, pfx)
      { 'n' => a["#{pfx}_n"], 'area_m2' => a["#{pfx}_a"].round(4), 'small_n' => a["#{pfx}_sn"], 'small_area_m2' => a["#{pfx}_sa"].round(4) }
    end

    def self.mt_acc(ctx, key, room)
      ctx['rows'][[key, room]] ||= mt_new
    end

    # "FL-01 Living room - floor" on tag FL-01 -> "Living room". '' unless the name is "<code> <room> - <location>"
    # with the code of the object's own tag (so "WL-01 wall B" or "TV unit - Living room" give no room).
    def self.mt_room_from_name(name, key, ctx)
      s = name.to_s.strip
      m = s.match(/\A[A-Za-z]{2,3}(?:[-_ ]?\d{1,3})?(?=[\s\-_.:])[\s\-_.:]+(.+)\z/)
      return '' unless m && m[1].include?(' - ')
      code = tag_code(s)[0]
      return '' unless code && code == mt_code(key, ctx)
      m[1].split(' - ').first.to_s.strip
    end

    def self.mt_code(key, ctx)
      (ctx['codes'][key] ||= tag_code(key))[0]
    end

    def self.mt_excluded?(key, ctx)
      return false if ctx['exclude'].empty?
      code = mt_code(key, ctx)
      code && ctx['exclude'].include?(code) ? true : false
    end

    def self.mt_container?(e)
      e.is_a?(Sketchup::Group) || e.is_a?(Sketchup::ComponentInstance)
    end

    def self.mt_visible?(e, ctx)
      ctx['hidden'] || !(e.hidden? || !layer_shown?(e.layer, ctx))
    end

    # Effective tag of an entity: inside an object with a code tag, only a nested code tag counts.
    def self.mt_key(e, key, ctx)
      own = untagged?(e.layer) ? nil : utf8(e.layer.name)
      return key if e.is_a?(Sketchup::Face) && key
      return key if key && (own.nil? || (mt_code(key, ctx) && mt_code(own, ctx).nil?))
      own || key || 'Untagged'
    end

    # A room group met by the walk goes by a mark of its own until all of them are known (mt_room_names).
    ROOM_MARK = "\u0001".freeze

    def self.mt_room_key(room, nm, e, wt, ctx)
      bb = e.definition.bounds
      box = nil
      unless bb.empty?
        pts = (0..7).map { |i| bb.corner(i).transform(wt) }
        box = [pts.map(&:x).min, pts.map(&:y).min, pts.map(&:z).min, pts.map(&:x).max, pts.map(&:y).max, pts.map(&:z).max].map { |v| v * 25.4 }
      end
      codes = mt_held(e.definition, ctx)
      key = "#{room.empty? ? nm : "#{room} / #{nm}"}#{ROOM_MARK}#{ctx['room_groups'].size}"
      ctx['room_groups'] << { 'key' => key, 'in' => room, 'name' => nm, 'id' => e.entityID, 'box' => box,
                              'fl' => codes.include?('FL'), 'cl' => codes.include?('CL') || codes.include?('CO') }
      key
    end

    # The codes of the visible tagged objects in a definition, at any depth.
    def self.mt_held(defn, ctx)
      memo = ctx['held']
      return memo[defn] if memo.key?(defn)
      memo[defn] = []
      out = []
      defn.entities.each do |x|
        next unless mt_container?(x) && mt_visible?(x, ctx)
        out << mt_code(utf8(x.layer.name), ctx) unless untagged?(x.layer)
        out.concat(mt_held(x.definition, ctx))
      end
      memo[defn] = out.compact.uniq
    end

    # The names of the room groups in the table: their own, or "Bedroom (2)" when another room of that name lies somewhere
    # else (a number no room of the model has). Groups without a row of the table (loose chairs) are no rooms: they are not
    # numbered. Rewrites the rows, the untagged places and the records of create_room.
    # Returns [rooms made of several groups, names shared by several rooms].
    def self.mt_room_names(ctx)
      used = {}
      ctx['rows'].each_key { |_t, rm| used[rm] = true }
      groups = ctx['room_groups']
      # (a level counts when a room in it does; the groups of a level come before the rooms in it)
      groups.reverse_each { |g| used[g['in']] = true if used[g['key']] }
      final = {}
      full = lambda { |g| r = final[g['in']] || g['in']; r.empty? ? g['name'] : "#{r} / #{g['name']}" }
      gone = []
      left = groups.select { |g| used[g['key']] }
      same = []
      split = []
      until left.empty?
        now, left = left.partition { |g| !g['in'].include?(ROOM_MARK) || final.key?(g['in']) }
        break if now.empty?
        lists = now.group_by { |g| full.call(g) }
        taken = {}
        used.each_key { |rm| taken[rm] = true }
        lists.each_key { |n| taken[n] = true }
        lists.each do |n, list|
          k = 1
          names = mt_same_rooms(list).each_with_index.map do |one, i|
            key = n
            if i > 0
              k += 1
              k += 1 while taken["#{n} (#{k})"]
              key = "#{n} (#{k})"
            end
            one.each { |g| final[g['key']] = key }
            if one.size > 1
              same << [one, key]
              gone.concat(one) # what create_room recorded for one of them is no check
            end
            { 'room' => key, 'id' => one.first['id'] }
          end
          split << { 'name' => n, 'rooms' => names } if names.size > 1
        end
      end
      groups.each { |g| final[g['key']] ||= full.call(g) }
      name = lambda { |rm| final[rm] || rm }
      rows = {}
      ctx['rows'].each do |(tag, rm), a|
        k = [tag, name.call(rm)]
        rows[k] ? mt_merge(rows[k], a) : rows[k] = a
      end
      direct = {}
      ctx['rows'].each_key { |_t, rm| direct[rm] = true }
      ctx['rows'] = rows
      ctx['untagged'].each_value { |u| u['room'] = name.call(u['room']) }
      gone.each { |g| ctx['room_recs'].delete(g['key']) }
      recs = {}
      ctx['room_recs'].each { |rm, q| recs[name.call(rm)] ||= q if used[rm] }
      ctx['room_recs'] = recs
      [same.map { |one, key| [one.select { |g| direct[g['key']] }, key] }.select { |l, _k| l.size > 1 }.map { |l, key| { 'room' => key, 'groups' => l.size } }, split]
    end

    # The groups of one name, told apart by place: [[groups of one room], ...]. One room: groups that overlap in plan and in
    # height (its finishes and its furniture); a flat one (a floor, a ceiling, a bed) goes with what stands on it, hangs over
    # it or lies under it; a strip (one wall, a curtain) with the nearest room.
    def self.mt_same_rooms(list)
      return [list] if list.size < 2
      n = list.size
      box = list.map { |g| g['box'] }
      kind = box.map { |b| b && ([b[3] - b[0], b[4] - b[1]].min < 500 ? :strip : (b[5] - b[2] < 1000 ? :flat : :tall)) }
      wide = (0...n).select { |i| kind[i] == :flat || kind[i] == :tall }
      return [list] if wide.empty?
      up = (0...n).to_a
      root = lambda do |i|
        i = up[i] until up[i] == i
        i
      end
      join = lambda do |i, j|
        a, b = [root.call(i), root.call(j)].minmax
        up[b] = a
      end
      near = Hash.new { |h, k| h[k] = [] } # the groups that overlap in plan
      row = wide.sort_by { |i| box[i][0] }
      row.each_with_index do |i, q|
        a = box[i]
        row[(q + 1)..-1].each do |j|
          b = box[j]
          break if b[0] >= a[3]
          w = [a[3], b[3]].min - [a[0], b[0]].max
          d = [a[4], b[4]].min - [a[1], b[1]].max
          next unless w > 0 && d > 0 && w * d >= 0.2 * [(a[3] - a[0]) * (a[4] - a[1]), (b[3] - b[0]) * (b[4] - b[1])].min
          near[i] << j
          near[j] << i
        end
      end
      # nothing of a room lies under its floor or over its ceiling
      fits = lambda do |i, j|
        mid = (box[j][2] + box[j][5]) / 2.0
        !(list[i]['fl'] && mid < box[i][2] - 1) && !(list[i]['cl'] && mid > box[i][5] + 1)
      end
      what = (0...n).map { |i| kind[i] != :flat || list[i]['fl'] == list[i]['cl'] ? nil : (list[i]['fl'] ? :floor : :ceiling) }
      wide.each do |i|
        a = box[i]
        if kind[i] == :tall
          near[i].each do |j|
            b = box[j]
            join.call(i, j) if kind[j] == :tall && [a[5], b[5]].min - [a[2], b[2]].max >= 0.2 * [a[5] - a[2], b[5] - b[2]].min
          end
          next
        end
        found = near[i].map do |j|
          b = box[j]
          gap = [b[2] - a[5], a[2] - b[5], 0.0].max
          if what[i] && what[i] == what[j] && gap < 1500 # two levels of a floor, a dropped ceiling
            [gap, j]
          elsif what[i] && what[j] && what[i] != what[j]
            gap >= 1500 && gap <= 8000 && fits.call(i, j) && fits.call(j, i) ? [gap, j] : nil
          else
            gap < 2000 && fits.call(i, j) && fits.call(j, i) ? [gap, j] : nil
          end
        end.compact.sort
        # what hangs over a room (its lights, its ceiling) belongs to the floor below it, whatever stands nearer upstairs
        mid = (a[2] + a[5]) / 2.0
        under = what[i] == :floor ? nil : near[i].select { |j| list[j]['fl'] && box[j][2] <= mid && mid - box[j][2] <= (what[i] ? 8000 : 5000) && fits.call(j, i) }.max_by { |j| box[j][2] }
        join.call(i, under) if under
        found.each_with_index { |(gap, j), q| join.call(i, j) if (q.zero? && under.nil?) || gap <= 50 }
      end
      (0...n).each do |i|
        next unless kind[i] == :strip
        a = box[i]
        best = wide.min_by do |j|
          b = box[j]
          d = [0, 1, 2].map { |q| [b[q] - a[q + 3], a[q] - b[q + 3], 0.0].max }
          [Math.sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]).round, [a[2], b[2]].max - [a[5], b[5]].min]
        end
        up[i] = root.call(best)
      end
      (0...n).each { |i| up[i] = root.call(wide.first) if box[i].nil? }
      (0...n).group_by { |i| root.call(i) }.values.sort_by(&:first).map { |l| l.map { |i| list[i] } }
    end

    # Does a definition hold (at any depth, visible) an object with a code tag? (rooms and levels do)
    def self.mt_holds_code?(defn, ctx)
      memo = ctx['holds']
      return memo[defn] if memo.key?(defn)
      memo[defn] = false
      memo[defn] = defn.entities.any? do |x|
        next false unless mt_container?(x) && mt_visible?(x, ctx)
        (!untagged?(x.layer) && mt_code(utf8(x.layer.name), ctx)) || mt_holds_code?(x.definition, ctx)
      end
    end

    # A pure container (a level): no faces and no code-tagged objects of its own, only other groups.
    def self.mt_pure?(defn, ctx)
      memo = ctx['pure']
      return memo[defn] if memo.key?(defn)
      memo[defn] = defn.entities.none? do |x|
        x.is_a?(Sketchup::Face) || (mt_container?(x) && !untagged?(x.layer) && mt_code(utf8(x.layer.name), ctx))
      end
    end

    # Hidden objects are skipped (unless include_hidden) and reported; hidden untagged groups only when they hold
    # tagged objects (a hidden room or level).
    def self.mt_skip(e, ekey, ctx)
      return false if mt_visible?(e, ctx)
      if mt_container?(e) && (ekey != 'Untagged' || mt_holds_code?(e.definition, ctx))
        s = ctx['skipped'][ekey] ||= { 'tag' => ekey, 'objects' => 0, 'hidden_tag' => false, 'names' => [] }
        s['objects'] += 1
        s['hidden_tag'] = true unless layer_shown?(e.layer, ctx)
        if ekey == 'Untagged' && s['names'].size < 10
          nm = utf8(e.name).strip
          s['names'] << { 'id' => e.entityID, 'name' => nm.empty? ? utf8(e.definition.name) : nm }
        end
      end
      true
    end

    # key = tag of the enclosing tagged object (nil outside any); counted = tags already counted by an ancestor;
    # room = room path; culprit = outermost untagged, non-room object we are inside (for the untagged report);
    # need_vol = the enclosing counted object is not solid, so its solid parts give the volume;
    # obj = id of the object counted for key (its runs are merged); pure = the room holds only rooms (a level).
    def self.mt_walk(ents, tr, key, counted, ctx, owner, room, culprit, need_vol, obj, pure)
      buckets = {}
      ents.each do |e|
        next unless e.is_a?(Sketchup::Face) || mt_container?(e) # edges, texts, guides... are not measured
        ekey = mt_key(e, key, ctx)
        if mt_excluded?(ekey, ctx)
          ctx['excluded'][ekey] += 1 if mt_container?(e)
          next
        end
        next if mt_skip(e, ekey, ctx)
        if e.is_a?(Sketchup::Face)
          (buckets[ekey] ||= []) << e
          next
        end
        wt = tr * e.transformation
        nm = utf8(e.name).strip
        defn = e.definition
        if ekey == 'Untagged' || (key.nil? && mt_code(ekey, ctx).nil? && mt_holds_code?(defn, ctx))
          # not a BOQ item: a named one is a room (a level when it only holds rooms), unless it is a part of an
          # untagged assembly; any other one is transparent
          if !nm.empty? && (room.empty? || pure) && (culprit.nil? || mt_holds_code?(defn, ctx))
            rname = mt_room_key(room, nm, e, wt, ctx)
            rec = e.get_attribute('su_mcp', 'room_q')
            if rec.is_a?(String)
              q = begin
                JSON.parse(rec)
              rescue StandardError
                nil
              end
              ctx['room_recs'][rname] = q if q.is_a?(Hash)
            end
            mt_walk(defn.entities, wt, nil, counted, ctx, e, rname, nil, false, nil,
                    mt_pure?(defn, ctx))
          else
            mt_walk(defn.entities, wt, nil, counted, ctx, e, room, ekey == 'Untagged' ? (culprit || e) : culprit,
                    false, nil, nm.empty? ? pure : false) # an unnamed group inside a level is transparent
          end
          next
        end
        # an untagged door/window (cuts an opening) inside a wall is not part of the wall finish
        if key && ekey == key && e.is_a?(Sketchup::ComponentInstance) && defn.behavior.cuts_opening?
          mt_acc(ctx, ekey, room)['nested']["(opening) #{utf8(defn.name)}"] += 1
          next
        end
        first = !counted.include?(ekey)
        # a group of objects that carry this tag themselves (6 FN-01 chairs grouped, the group tagged FN-01 too)
        # is only a container: its objects are counted
        if first && mt_wrapper?(defn, ekey, ctx)
          mt_walk(defn.entities, wt, ekey, counted, ctx, e, room, culprit, false, nil, false)
          next
        end
        eroom = room
        eobj = obj
        if first
          eroom = mt_room_from_name(nm, ekey, ctx) if room.empty?
          mt_object(e, wt, ekey, ctx, eroom)
          eobj = e.entityID
        elsif e.is_a?(Sketchup::ComponentInstance)
          mt_acc(ctx, ekey, eroom)['nested'][utf8(defn.name)] += 1
        end
        child_vol = first || need_vol ? !mt_volume(e, tr, ekey, ctx, eroom) : false
        # geometry of its own that is not a solid: its volume is missing
        mt_acc(ctx, ekey, eroom)['not_solid'] += 1 if child_vol && defn.entities.any? { |x| x.is_a?(Sketchup::Face) }
        mt_walk(defn.entities, wt, ekey, first ? counted + [ekey] : counted, ctx, e, eroom, culprit, child_vol, eobj, false)
      end
      buckets.each do |k, faces|
        if k == 'Untagged'
          mt_untagged(faces, ctx, culprit || owner, room)
          next
        end
        mt_pieces(faces).each { |pc| mt_piece(pc, tr, k, k != key, ctx, owner, room, k == key ? obj : nil) }
      end
    end

    # Does a definition hold (at any depth) a visible group/component that carries `key` itself?
    def self.mt_wrapper?(defn, key, ctx)
      memo = ctx['wrap']
      mk = [defn, key]
      return memo[mk] if memo.key?(mk)
      memo[mk] = false # also stops a recursive definition
      memo[mk] = defn.entities.any? do |x|
        next false unless mt_container?(x) && mt_visible?(x, ctx)
        (!untagged?(x.layer) && utf8(x.layer.name) == key) || mt_wrapper?(x.definition, key, ctx)
      end
    end

    # Adds the volume of a solid object (with its parents' scaling); false when it is not solid.
    def self.mt_volume(e, tr, key, ctx, room)
      v = e.volume
      return false unless v && v > 0
      mt_acc(ctx, key, room)['volume'] += v * volume_scale(tr) * IN3_TO_M3
      true
    end

    # Pieces of a list of faces: faces that share an edge, following only faces of the list (not other tags).
    def self.mt_pieces(faces)
      return [faces] if faces.size == 1
      inb = {}
      faces.each { |f| inb[f] = true }
      seen = {}
      out = []
      faces.each do |f|
        next if seen[f]
        seen[f] = true
        pc = [f]
        i = 0
        while i < pc.size
          pc[i].edges.each do |ed|
            ed.faces.each do |g|
              next if seen[g] || !inb[g]
              seen[g] = true
              pc << g
            end
          end
          i += 1
        end
        out << pc
      end
      out
    end

    # Geometry in no tagged object, reported per outermost untagged object (or the room / top level holding it).
    def self.mt_untagged(faces, ctx, holder, room)
      id = holder ? holder.entityID : 0
      u = ctx['untagged'][id]
      if u.nil?
        return if ctx['untagged'].size >= 50
        name = if holder.nil?
                 '(top level)'
               elsif holder.is_a?(Sketchup::ComponentInstance) && holder.name.to_s.empty?
                 utf8(holder.definition.name)
               else
                 utf8(holder.name)
               end
        u = ctx['untagged'][id] = { 'id' => holder ? id : nil, 'name' => name, 'room' => room, 'faces' => 0 }
      end
      u['faces'] += faces.size
    end

    def self.mt_object(e, wt, key, ctx, room)
      a = mt_acc(ctx, key, room)
      a['count'] += 1
      name = if e.is_a?(Sketchup::Group)
               e.name.to_s.empty? ? '[Group]' : "[Group] #{utf8(e.name)}"
             else
               utf8(e.definition.name)
             end
      a['items'][name] += 1
      a['ids'] << e.entityID if a['ids'].size < 50
      # Width x height in the object's own axes; the height axis is the local axis that stands most upright
      # (a rotated curtain, or one drawn flat and stood up, keeps its real size).
      bb = e.definition.bounds
      return if bb.empty?
      if ctx['open_codes'].include?(mt_code(key, ctx)) && (ctx['doors'].size < 2000 || !(ctx['capped']['doors'] = true))
        ctx['doors'] << { 'c' => bb.center.transform(wt), 'id' => e.entityID, 'name' => name, 'tag' => key }
      end
      m = wt.to_a
      cols = [[m[0], m[1], m[2]], [m[4], m[5], m[6]], [m[8], m[9], m[10]]]
      sizes = []
      up = []
      sc = axis_scales(wt)
      [bb.width, bb.height, bb.depth].each_with_index do |ext, i|
        sizes << ext * sc[i]
        len = Math.sqrt(cols[i][0]**2 + cols[i][1]**2 + cols[i][2]**2)
        up << (len > 0 ? cols[i][2].abs / len : 0.0)
      end
      hax = (0..2).max_by { |i| up[i] }
      width = (0..2).reject { |i| i == hax }.map { |i| sizes[i] }.max
      a['elev'] += width * sizes[hax] * IN2_TO_M2
    end

    STRIP_W    = 30 / 25.4  # a face narrower than 30 mm is the edge of a board, not a finished surface
    FASCIA_LOW = 400 / 25.4 # an exposed side up to 400 mm high is a riser (a platform), a taller one a fascia or a flank
    NEAR       = 50 / 25.4  # something within 50 mm in front of a face hides it
    RUN_PACK   = 30 / 25.4  # two parts of a run at the same height are one only when packed this close
    MAX_RAYS   = 4000       # exposure tests per takeoff
    EDGE_H     = 100 / 25.4 # the side of a floor piece up to 100 mm high: a step only over a finished floor

    # The faces of a piece turned one consistent way (as Orient Faces does), whatever way each was drawn: +1 / -1 per
    # face, following the edges two of its faces share, from the largest face of each connected part.
    def self.mt_orient(faces, idx, areas)
      sgn = Array.new(faces.size)
      (0...faces.size).sort_by { |i| -areas[i] }.each do |s|
        next if sgn[s]
        sgn[s] = 1
        q = [s]
        until q.empty?
          i = q.pop
          f = faces[i]
          f.edges.each do |e|
            fs = e.faces.select { |x| idx.key?(x) }
            next unless fs.size == 2
            g = fs[0] == f ? fs[1] : fs[0]
            j = idx[g]
            next if sgn[j]
            sgn[j] = e.reversed_in?(f) != e.reversed_in?(g) ? sgn[i] : -sgn[i]
            q << j
          end
        end
      end
      sgn
    end

    # The edge of a board (or of any thin part): a face narrower than STRIP_W and much longer than wide. 2 x area /
    # perimeter is the width of a long face; a small square face (a mosaic tile) is not an edge.
    def self.mt_strip?(area, per)
      return true if per <= 0
      w = 2 * area / per
      w < STRIP_W && per / 2.0 - w > 3.5 * w
    end

    # Indexes of the faces of the piece that share an edge with face i.
    def self.mt_neighbours(faces, idx, i)
      out = []
      faces[i].edges.each do |e|
        e.faces.each do |g|
          j = idx[g]
          out << j if j && j != i
        end
      end
      out.uniq
    end

    # Does the face look into a room on the side `w` points to (world vector)? Two rays: from a point of the face
    # outwards - something within NEAR, or the back of a face (the ray started inside a solid standing against the
    # face), hides it; then down from the space in front of it - with nothing below (no floor: the thickness of a wall
    # that is not modelled, outside the room) it does not look into a room. An open piece is tried both ways.
    def self.mt_exposed?(f, tr, w, both, ctx, over_floor = false)
      return false if (ctx['rays'] += 1) > MAX_RAYS
      mesh = f.mesh(0)
      pts = mesh.polygon_points_at(1)
      return false unless pts && pts.size >= 3
      c = Geom::Point3d.new((pts[0].x + pts[1].x + pts[2].x) / 3.0, (pts[0].y + pts[1].y + pts[2].y) / 3.0,
                            (pts[0].z + pts[1].z + pts[2].z) / 3.0).transform(tr)
      (both ? [w, w.reverse] : [w]).any? do |dir|
        hit = model.raytest([c.offset(dir, 1.mm), dir], true)
        if hit
          next false if hit[0].distance(c) < NEAR
          ent = hit[1].last
          if ent.is_a?(Sketchup::Face)
            t = IDENTITY
            hit[1][0...-1].each { |x| t = t * x.transformation if x.respond_to?(:transformation) }
            # (a single face drawn inside out across the room has free edges: it is not a solid against this one)
            next false if dot(ent.normal.transform(t), dir) > 0.2 && ent.edges.none? { |e| e.faces.size < 2 }
          end
        end
        down = Geom::Vector3d.new(0, 0, -1)
        below = model.raytest([c.offset(dir, NEAR + 10.mm), down], true)
        next false if below.nil?
        next true unless over_floor
        # the edge of a floor layer: bare structure below it is the gap at a wall, a floor finish is a room; a piece of
        # furniture or any other tagged object in between is looked through
        found = false
        4.times do
          codes = below[1].map { |x| x.respond_to?(:layer) && !untagged?(x.layer) ? mt_code(utf8(x.layer.name), ctx) : nil }.compact
          found = codes.include?('FL')
          break if found || codes.empty? || codes.include?('EX')
          below = model.raytest([below[0].offset(down, 1.mm), down], true)
          break if below.nil?
        end
        found
      end
    rescue StandardError
      false
    end

    # Area (square inches) of a loop, from the world positions of its vertices.
    def self.mt_loop_area(lp, pos)
      pts = lp.vertices.map { |vx| pos[vx] }
      nx = ny = nz = 0.0
      pts.each_with_index do |p, i|
        q = pts[(i + 1) % pts.size]
        nx += (p.y - q.y) * (p.z + q.z)
        ny += (p.z - q.z) * (p.x + q.x)
        nz += (p.x - q.x) * (p.y + q.y)
      end
      Math.sqrt(nx * nx + ny * ny + nz * nz) / 2.0
    end

    # Openings cut into an edge of a piece (a door in a wall, a recess at the side of a floor): the parts of its outline
    # that leave one side of the piece's box and come back to the same side. Square inches. A bite out of a corner
    # (it ends on another side) is not taken for an opening: the piece may simply be L-shaped.
    # which: the sides looked at (0 bottom, 1 top, 2 and 3 the ends).
    def self.mt_notches(lp, pos, u, v, lo1, hi1, lo2, hi2, which = [0, 1, 2, 3])
      mt_notch_areas(lp.vertices.map { |vx| q = pos[vx]; [dot(q, u), dot(q, v)] }, lo1, hi1, lo2, hi2, which)
    end

    def self.mt_notch_areas(pts, lo1, hi1, lo2, hi2, which = [0, 1, 2, 3])
      m = pts.size
      return [] if m < 6
      area2 = 0.0
      m.times { |i| p = pts[i]; q = pts[(i + 1) % m]; area2 += p[0] * q[1] - q[0] * p[1] }
      pts.reverse! if area2 < 0 # counter-clockwise from here on
      tol = FLAT_TOL
      sides = [lambda { |p| (p[1] - lo2).abs < tol }, lambda { |p| (p[1] - hi2).abs < tol },
               lambda { |p| (p[0] - lo1).abs < tol }, lambda { |p| (p[0] - hi1).abs < tol }].values_at(*which)
      out = []
      sides.each do |side|
        flags = pts.map { |p| side.call(p) }
        next unless flags.any?
        m.times do |i|
          next unless flags[i] && !flags[(i + 1) % m]
          j = (i + 1) % m
          steps = 1
          while !flags[j] && steps < m
            j = (j + 1) % m
            steps += 1
          end
          next unless flags[j] && steps < m
          # the outline from i to j, closed along the side: clockwise = outside the piece = a notch
          s = 0.0
          k = i
          while true
            nx = k == j ? i : (k + 1) % m
            s += pts[k][0] * pts[nx][1] - pts[nx][0] * pts[k][1]
            break if k == j
            k = (k + 1) % m
          end
          out << -s / 2.0 if s < -1e-6
        end
      end
      out
    end

    # A wall that turns (curved, segmented, an L or a U) drawn as a solid: its two long sides, told apart from its ends and
    # the jambs of its openings (faces as wide as the wall is thick, between two faces that look opposite ways).
    # { 'a', 'b' => faces of each side, 'l' => ends and jambs, 'one' => m2 of one side, the mean of both, 't' => thickness },
    # or nil when the piece is not a wall of one thickness.
    def self.mt_ribbon(faces, idx, normals, areas, pos, height, vol, max_t)
      up = (0...faces.size).select { |i| normals[i].z.abs < 0.17 }
      return nil if up.size < 6 || height < FLAT_TOL
      upright = {}
      up.each { |i| upright[i] = true }
      side = {} # the upright faces met at the upright edges of a face
      all = {}  # ... at any of its edges
      up.each do |i|
        side[i] = []
        all[i] = []
        faces[i].edges.each do |e|
          p = pos[e.start]
          q = pos[e.end]
          l = p.distance(q)
          next unless l > 0
          e.faces.each do |g|
            j = idx[g]
            next if j.nil? || j == i || !upright[j]
            all[i] << j
            side[i] << j if (p.z - q.z).abs > 0.7 * l
          end
        end
      end
      width = {}
      ends = {}
      up.each do |i|
        w = normals[i]
        l = Math.sqrt(w.x * w.x + w.y * w.y)
        along = faces[i].vertices.map { |vx| (pos[vx].y * w.x - pos[vx].x * w.y) / l }
        width[i] = along.max - along.min
        next if width[i] > max_t
        nb = side[i].uniq.select { |j| dot(w, normals[j]).abs < 0.75 } # (an end may be cut at an angle)
        pair = nb.combination(2).find { |j, k| dot(normals[j], normals[k]) < -0.7 }
        ends[i] = pair if pair
      end
      total = up.inject(0.0) { |s, i| s + areas[i] / IN2_TO_M2 }
      t = if vol > 0
            2 * vol / total
          elsif !ends.empty?
            ends.keys.map { |i| width[i] }.min
          end
      # (an open casing round a plinth or a half wall is measured on every side: only a board without its underside is a solid)
      return nil if t.nil? || t > (vol > 0 ? max_t : [max_t, 50 / 25.4].min)
      ends.delete_if { |i, _| width[i] > 1.5 * t + FLAT_TOL }
      comp = {}
      n = 0
      up.each do |f0|
        next if ends[f0] || comp[f0]
        comp[f0] = n
        q = [f0]
        until q.empty?
          all[q.pop].each do |j|
            next if ends[j] || comp[j]
            comp[j] = n
            q << j
          end
        end
        n += 1
      end
      return nil if n < 2
      color = { 0 => 0 }
      if ends.empty?
        return nil unless n == 2 # a ring: its outer and its inner side
        color[1] = 1
      else
        links = ends.values.map { |j, k| [comp[j], comp[k]] }
        return nil if links.any? { |x, y| x.nil? || y.nil? || x == y }
        links = links.uniq
        loop do
          open = links.find { |x, y| color.key?(x) != color.key?(y) }
          break unless open
          x, y = color.key?(open[0]) ? open : open.reverse
          color[y] = 1 - color[x]
        end
        return nil if color.size < n || links.any? { |x, y| color[x] == color[y] }
      end
      sides = [[], []]
      comp.each { |i, c| sides[color[c]] << i }
      a, b = sides.map { |l| l.inject(0.0) { |s, i| s + areas[i] } }
      one = (a + b) / 2.0
      return nil if [a, b].min < 0.5 * [a, b].max || one / IN2_TO_M2 / height < 3 * t
      if vol <= 0
        lid = (0...faces.size).inject(0.0) { |s, i| normals[i].z.abs > 0.7 ? s + areas[i] / IN2_TO_M2 : s }
        return nil if lid < 0.7 * t * one / IN2_TO_M2 / height
      end
      { 'a' => sides[0], 'b' => sides[1], 'l' => ends.keys, 'one' => one, 't' => t }
    end

    # Is a hole closed by a recess (a niche)? A face that looks the same way lies behind its middle, less than the thickness of
    # the piece away: not the far wall of the room. vs: the corners of the hole; n: the way its face looks; skip: faces not asked.
    def self.mt_recess?(faces, normals, pos, vs, n, t, skip)
      ctr = Geom::Point3d.new(*[:x, :y, :z].map { |c| vs.inject(0.0) { |s, vx| s + vx.position.send(c) } / vs.size })
      faces.each_with_index.any? do |g, j|
        next false if skip[j] || dot(normals[j], n) < 0.95
        off = dot(pos[g.vertices.first], normals[j])
        next false if vs.map { |vx| (off - dot(pos[vx], normals[j])).abs }.min > t + FLAT_TOL # (from its nearest corner: a curve)
        [Sketchup::Face::PointInside, Sketchup::Face::PointOnEdge, Sketchup::Face::PointOnVertex].include?(g.classify_point(ctr.project_to_plane(g.plane)))
      end
    end

    # The holes in face i of a piece t thick (m2): inner loops no face of the piece fills, and no recess behind them.
    def self.mt_holes(faces, i, idx, normals, pos, t)
      f = faces[i]
      n = normals[i]
      off = dot(pos[f.vertices.first], n)
      out = []
      f.loops.each do |lp|
        next if lp.outer?
        filled = lp.edges.any? do |e2|
          e2.faces.any? do |g|
            j = idx[g]
            j && j != i && dot(normals[j], n).abs > 0.99 && (dot(pos[g.vertices.first], n) - off).abs < FLAT_TOL
          end
        end
        filled ||= mt_recess?(faces, normals, pos, lp.vertices, n, t, { i => true })
        out << mt_loop_area(lp, pos) * IN2_TO_M2 unless filled
      end
      out
    end

    # The openings in one long side of a wall that turns (m2), from the border of its faces taken together: an opening that
    # crosses several faces of a curve is one. Lengths run along the wall. At the top each face is looked at by itself: a wall
    # can have a lower leg between two others.
    def self.mt_side_openings(faces, list, idx, normals, pos, t)
      on = {}
      list.each { |i| on[i] = true }
      # the narrow sides of a niche (they stand between two faces that look the same way) are not part of the long side
      list = list.reject do |i|
        w = normals[i]
        along = faces[i].vertices.map { |vx| pos[vx].y * w.x - pos[vx].x * w.y }
        next false if along.max - along.min > 1.5 * t + FLAT_TOL
        nb = mt_neighbours(faces, idx, i).select { |j| on[j] && dot(w, normals[j]).abs < 0.75 }
        nb.combination(2).any? { |j, k| dot(normals[j], normals[k]) > 0.7 }
      end
      on = {}
      list.each { |i| on[i] = true }
      part = {} # the faces that hang together
      list.each do |i0|
        next if part[i0]
        part[i0] = i0
        q = [i0]
        until q.empty?
          mt_neighbours(faces, idx, q.pop).each do |j|
            next if !on[j] || part[j]
            part[j] = i0
            q << j
          end
        end
      end
      out = []
      list.group_by { |i| part[i] }.each_value do |one|
        # the edges with one face of the side, each with the direction of the wall there
        border = []
        at = Hash.new { |h, k| h[k] = [] }
        one.each do |i|
          w = normals[i]
          l = Math.sqrt(w.x * w.x + w.y * w.y)
          faces[i].edges.each do |e|
            next unless e.faces.count { |g| idx[g] && on[idx[g]] } == 1
            at[e.start] << border.size
            at[e.end] << border.size
            border << [e, -w.y / l, w.x / l, w]
          end
        end
        seen = {}
        flat = []  # outlines that close along the wall: [length, height] of their corners, the corners, the way it looks
        round = [] # the lower and the upper border of a wall that runs round a room
        border.each_index do |k0|
          next if seen[k0]
          first = v = border[k0][0].start
          k = k0
          s = 0.0
          pts = []
          vs = []
          look = Geom::Vector3d.new(0, 0, 0)
          until k.nil?
            seen[k] = true
            e, ax, ay, w = border[k]
            vs << v
            look = Geom::Vector3d.new(look.x + w.x, look.y + w.y, look.z + w.z)
            nx = e.start == v ? e.end : e.start
            pa = pos[v]
            pb = pos[nx]
            pts << [s, pa.z]
            s += (pb.x - pa.x) * ax + (pb.y - pa.y) * ay
            v = nx
            break if v == first
            k = at[v].find { |x| !seen[x] }
          end
          next unless v == first && pts.size > 2
          s.abs > 1 ? round << [pts, s] : flat << [pts, vs, look]
        end
        size = lambda { |pts| m = pts.size; (0...m).inject(0.0) { |t, i| p = pts[i]; q = pts[(i + 1) % m]; t + p[0] * q[1] - q[0] * p[1] }.abs / 2.0 }
        if round.empty?
          most = flat.max_by { |pts, _vs, _w| size.call(pts) }
          next if most.nil?
          flat.delete(most)
          outer = most[0]
          ls = outer.map(&:first)
          zs = outer.map(&:last)
          out.concat(mt_notch_areas(outer, ls.min, ls.max, zs.min, zs.max, [0, 2, 3]))
        end
        one.each { |i| out.concat(mt_notches(faces[i].outer_loop, pos, *mt_flat(faces[i], normals[i], pos), [1])) }
        base = round.map { |pts, _s| pts.map(&:last).min }.min
        round.each do |pts, s|
          next if (pts.map(&:last).min - base).abs > FLAT_TOL # its upper border
          from = pts.index { |p| (p[1] - base).abs < FLAT_TOL }
          turn = pts[from..-1] + (pts[0..from]).map { |p| [p[0] + s, p[1]] }
          run = 0.0
          turn.each_cons(2) do |p, q|
            run += ((p[1] + q[1]) / 2.0 - base) * (q[0] - p[0])
            next unless (q[1] - base).abs < FLAT_TOL
            out << run.abs if run.abs > 1e-6
            run = 0.0
          end
        end
        skip = {}
        one.each { |i| skip[i] = true }
        flat.each { |pts, vs, w| out << size.call(pts) unless mt_recess?(faces, normals, pos, vs, w.normalize, t, skip) }
      end
      out.select { |x| x > 1e-3 }.map { |x| x * IN2_TO_M2 }
    end

    # An upright face of a turning wall in its own axes: [along, up, from, to, bottom, top].
    def self.mt_flat(f, w, pos)
      l = Math.sqrt(w.x * w.x + w.y * w.y)
      along = Geom::Vector3d.new(-w.y / l, w.x / l, 0)
      s = f.vertices.map { |vx| dot(pos[vx], along) }
      z = f.vertices.map { |vx| pos[vx].z }
      [along, Geom::Vector3d.new(0, 0, 1), s.min, s.max, z.min, z.max]
    end

    # One piece: faces with the same tag in one container that share edges. standalone = the faces carry their
    # own tag (outside any tagged object), so they also add width x height and count as loose faces.
    # obj = the counted object holding the piece: its straight runs are merged at the end (mt_finish_runs).
    def self.mt_piece(faces, tr, key, standalone, ctx, owner, room, obj)
      a = mt_acc(ctx, key, room)
      pos = {}
      areas = faces.map { |f| f.area(tr) * IN2_TO_M2 }
      normals = faces.map { |f| world_normal(f, tr, pos) }
      faces.each { |f| f.vertices.each { |vx| pos[vx] ||= vx.position.transform(tr) } }
      idx = {}
      faces.each_with_index { |f, i| idx[f] = i }
      # closed piece: every edge is shared by two of its faces (a board, a wall solid)
      uses = Hash.new(0)
      faces.each { |f| f.edges.each { |e2| uses[e2] += 1 } }
      closed = !uses.empty? && uses.values.all? { |c| c >= 2 }
      # board edges: 2 x area / perimeter is the width of a long narrow face
      strip = faces.each_with_index.map do |f, i|
        mt_strip?(areas[i] / IN2_TO_M2, f.edges.inject(0.0) { |s, e2| s + pos[e2.start].distance(pos[e2.end]) }) &&
          mt_neighbours(faces, idx, i).none? { |j| dot(normals[i], normals[j]).abs > 0.5 }
      end
      if strip.all? && !faces.empty? # a narrow piece (a threshold, a slat): its widest side is the surface, the rest its edges
        wide = (0...faces.size).max_by { |i| areas[i] }
        strip = faces.each_index.map { |i| dot(normals[i], normals[wide]).abs <= 0.99 }
      end
      # one consistent orientation: outwards for a closed piece (its volume is positive); for an open piece with faces
      # looking both up and down (a board without its edges) the upper faces look up
      sgn = mt_orient(faces, idx, areas)
      vol = 0.0
      two_layer = false
      if closed
        cnt0 = pos.size.to_f
        mx = pos.values.inject(0.0) { |s, q| s + q.x } / cnt0
        my = pos.values.inject(0.0) { |s, q| s + q.y } / cnt0
        mz = pos.values.inject(0.0) { |s, q| s + q.z } / cnt0
        faces.each_with_index do |f, i|
          q = pos[f.vertices.first]
          w = normals[i]
          vol += sgn[i] * (areas[i] / IN2_TO_M2) * ((q.x - mx) * w.x + (q.y - my) * w.y + (q.z - mz) * w.z) / 3.0
        end
        if vol < 0
          sgn = sgn.map { |s| -s }
          vol = -vol
        end
      else
        zu = zd = au = ad = 0.0
        faces.each_with_index do |f, i|
          next if strip[i]
          wz = sgn[i] * normals[i].z
          next if wz.abs <= 0.17
          zm = f.vertices.inject(0.0) { |s, vx| s + pos[vx].z } / f.vertices.size
          if wz > 0
            zu += zm * areas[i]
            au += areas[i]
          else
            zd += zm * areas[i]
            ad += areas[i]
          end
        end
        # two layers of about the same size (a board without its edges); a skin with a small ledge is one surface
        two_layer = au > 0 && ad > 0 && [au, ad].min >= 0.5 * [au, ad].max
        sgn = sgn.map { |s| -s } if two_layer && zu / au < zd / ad - FLAT_TOL
      end
      normals = normals.each_with_index.map { |w, i| sgn[i] < 0 ? w.reverse : w }
      big = (0...faces.size).max_by { |i| areas[i] }
      n = normals[big]
      # ud: along the longest edge of the largest face, in its plane; u: horizontal for anything not lying flat
      ed = faces[big].edges.max_by { |x| pos[x.start].distance(pos[x.end]) }
      d = pos[ed.end] - pos[ed.start]
      k = dot(d, n)
      d = Geom::Vector3d.new(d.x - n.x * k, d.y - n.y * k, d.z - n.z * k)
      ud = d.length > 0 ? d.normalize : Geom::Vector3d.new(1, 0, 0)
      u = n.z.abs < 0.98 ? n.cross(Geom::Vector3d.new(0, 0, 1)).normalize : ud
      v = n.cross(u).normalize
      vd = n.cross(ud).normalize
      lo = Array.new(5)
      hi = Array.new(5)
      xmin = xmax = ymin = ymax = zmin = zmax = nil
      sx = sy = sz = 0.0
      axes = [n, u, v, ud, vd]
      pos.each_value do |q|
        5.times do |i|
          s = q.x * axes[i].x + q.y * axes[i].y + q.z * axes[i].z
          lo[i] = s if lo[i].nil? || s < lo[i]
          hi[i] = s if hi[i].nil? || s > hi[i]
        end
        xmin = q.x if xmin.nil? || q.x < xmin
        xmax = q.x if xmax.nil? || q.x > xmax
        ymin = q.y if ymin.nil? || q.y < ymin
        ymax = q.y if ymax.nil? || q.y > ymax
        zmin = q.z if zmin.nil? || q.z < zmin
        zmax = q.z if zmax.nil? || q.z > zmax
        sx += q.x
        sy += q.y
        sz += q.z
      end
      lo0 = lo[0]
      hi0 = hi[0]
      lo1 = lo[1]
      hi1 = hi[1]
      lo2 = lo[2]
      hi2 = hi[2]
      t = hi0 - lo0
      su = hi1 - lo1
      sv = hi2 - lo2
      flat = t < FLAT_TOL
      thin = flat || (t <= ctx['ratio'] * [su, sv].min && t <= ctx['max_t'])
      upright = n.z.abs < 0.17
      nonvert = side = horiz = 0.0
      curved = false
      par = []
      faces.each_with_index do |f, i|
        ar = areas[i]
        w = normals[i]
        c = dot(w, n)
        if w.z.abs >= 0.17
          nonvert += ar
        else
          side += ar
          curved = true if c.abs > 0.17 && c.abs < 0.99
        end
        horiz += ar * Math.sqrt(w.x * w.x + w.y * w.y)
        par << [ar, c, dot(pos[f.vertices.first], n)] if c.abs > 0.99
      end
      # the two sides of the piece, by the direction its faces look (a pilaster or a niche on one side stays on its
      # side); a single skin has one side only, however its faces were drawn
      side_a = side_b = 0.0
      par.each { |ar, c, _| c > 0 ? side_a += ar : side_b += ar }
      if closed && !flat && (side_a.zero? || side_b.zero?)
        side_a = side_b = 0.0
        mid = (lo0 + hi0) / 2.0
        par.each { |ar, _, off| off < mid ? side_a += ar : side_b += ar }
      end
      one_sided = flat || side_a.zero? || side_b.zero?
      one = one_sided ? side_a + side_b : [side_a, side_b].min
      label = lambda do
        { 'id' => owner ? owner.entityID : nil, 'name' => owner ? utf8(owner.name) : '(faces at the top level)',
          'size_mm' => [su, sv, t].map { |x| to_mm(x).round } }
      end
      in_plan = thin && !upright && !curved && side_a + side_b >= 0.9 * nonvert
      if in_plan
        a['plan'] += one
      else
        a['plan'] += closed ? nonvert / 2.0 : nonvert
      end
      a['side'] += side

      # ---- the real surfaces, whatever the piece is: faces looking up / down, and the vertical faces between two levels
      # of the same side (risers, the drop of a stepped ceiling). A vertical face between the upper and the lower side
      # is an edge of the piece: counted only when nothing hides it (the fascia of a box bulkhead, a platform front).
      code = mt_code(key, ctx)
      surf = ctx['real_codes'].nil? || code.nil? || ctx['real_codes'].include?(code) # not for furniture, lights...
      cls = faces.each_index.map do |i|
        if !surf || strip[i] then nil
        elsif normals[i].z > 0.17 then :u
        elsif normals[i].z < -0.17 then :d
        else :v
        end
      end
      up = down = ru = rd = box_low = box_tall = 0.0
      res = {}
      pend = []
      wrapped = upright && !thin && !closed
      open_skin = false
      if upright && curved && !closed
        vx = vy = tot = 0.0
        faces.each_index do |i|
          next if strip[i] || normals[i].z.abs >= 0.17
          vx += areas[i] * normals[i].x
          vy += areas[i] * normals[i].y
          tot += areas[i]
        end
        open_skin = tot > 0 && Math.sqrt(vx * vx + vy * vy) > 0.3 * tot
      end
      # (a dropped ceiling box or a kerb that turns keeps its undersides, tops and drops)
      ribbon = surf && upright && (curved || !thin) && !open_skin && !%w[CL FL].include?(code) ? mt_ribbon(faces, idx, normals, areas, pos, zmax - zmin, vol, ctx['max_t']) : nil
      wrapped = false if ribbon
      lining = thin && owner && owner.get_attribute('su_mcp', 'part') == 'reveal'
      # the faces measured as the wall side of an upright piece (below): not also its risers or exposed sides
      as_wall = faces.each_index.map do |i|
        next false if strip[i] || lining || !upright || normals[i].z.abs >= 0.17
        wrapped || ribbon || (thin && (curved || dot(normals[i], n).abs > 0.99))
      end
      faces.each_index do |i|
        if cls[i] == :u
          up += areas[i]
        elsif cls[i] == :d
          down += areas[i]
        elsif cls[i] == :v
          next if as_wall[i]
          nb = mt_neighbours(faces, idx, i).map { |j| cls[j] }
          hu = nb.include?(:u)
          hd = nb.include?(:d)
          if hu && hd
            next if thin && upright
            zs = faces[i].vertices.map { |vx| pos[vx].z }
            hgt = zs.max - zs.min
            if mt_exposed?(faces[i], tr, normals[i], !closed, ctx, !upright && hgt <= EDGE_H && code == 'FL')
              hgt <= FASCIA_LOW ? box_low += areas[i] : box_tall += areas[i]
            end
          elsif hu
            res[i] = :u
          elsif hd
            res[i] = :d
          else
            pend << i
          end
        end
      end
      pend.each do |i| # touching only other vertical faces: like the returns it touches
        got = mt_neighbours(faces, idx, i).map { |j| res[j] }.compact.uniq
        res[i] = got.first if got.size == 1
      end
      res.each { |i, s| s == :u ? ru += areas[i] : rd += areas[i] }
      if !closed && !two_layer # a single skin: the same surface whichever way it looks
        up = down = up + down
        ru = rd = ru + rd
      end
      a['up'] += up
      a['down'] += down
      a['rise_up'] += ru
      a['rise_down'] += rd
      a['box_low'] += box_low
      a['box_tall'] += box_tall

      # ---- an upright piece (a wall): its returns and reveals, i.e. the faces across it between two levels of one side
      # (a niche, a pilaster, a panel wrapped into an opening), and its free ends and jambs when nothing hides them
      reveal = 0.0
      facing = nil
      if ribbon
        # a finish: the side that looks into the room, when only one does; a partition: the mean of its two sides
        one = ribbon['one']
        if code == 'WL'
          look = %w[a b].map { |s| ribbon[s].sort_by { |i| -areas[i] }.first(3).any? { |i| mt_exposed?(faces[i], tr, normals[i], !closed, ctx) } }
          facing = look[0] ? 'a' : 'b' if look[0] != look[1]
          one = ribbon[facing].inject(0.0) { |s, i| s + areas[i] } if facing
        end
        faces.each_index do |i|
          next if strip[i]
          level = normals[i].z.abs > 0.7
          next unless level || ribbon['l'].include?(i)
          next if level && faces[i].vertices.all? { |vx| pos[vx].z - zmin < FLAT_TOL || zmax - pos[vx].z < FLAT_TOL }
          reveal += areas[i] if mt_exposed?(faces[i], tr, normals[i], !closed, ctx)
        end
      elsif upright && thin && surf
        clf = faces.each_index.map do |i|
          next nil if strip[i]
          c = dot(normals[i], n)
          c > 0.17 ? :a : (c < -0.17 ? :b : :l)
        end
        ra = rb = rt = 0.0
        resf = {}
        pendf = []
        faces.each_index do |i|
          next unless clf[i] == :l
          # the underside of the piece itself is never a reveal (the head of an opening is higher up)
          next if normals[i].z < -0.7 && faces[i].vertices.all? { |vx| pos[vx].z - zmin < FLAT_TOL }
          next if normals[i].z > 0.7 && faces[i].vertices.all? { |vx| zmax - pos[vx].z < FLAT_TOL }
          nb = mt_neighbours(faces, idx, i).map { |j| clf[j] }
          ha = nb.include?(:a)
          hb = nb.include?(:b)
          if ha && hb
            rt += areas[i] if mt_exposed?(faces[i], tr, normals[i], !closed, ctx)
          elsif ha
            resf[i] = :a
          elsif hb
            resf[i] = :b
          else
            pendf << i
          end
        end
        pendf.each do |i|
          got = mt_neighbours(faces, idx, i).map { |j| resf[j] }.compact.uniq
          resf[i] = got.first if got.size == 1
        end
        resf.each { |i, s| s == :a ? ra += areas[i] : rb += areas[i] }
        reveal = (one_sided ? ra + rb : [ra, rb].max) + rt
      end
      # an open piece that is not a thin board but stands upright (a casing wrapped round a column, two walls of a
      # corner drawn as one skin): every upright face is finished surface, once
      wrap = 0.0
      faces.each_index { |i| wrap += areas[i] if !strip[i] && normals[i].z.abs < 0.17 } if wrapped
      reveal = 0.0 if wrapped || open_skin
      a['reveal'] += reveal

      # ---- openings in the main side of a thin piece: holes (inner loops no face of the piece fills) and notches cut
      # into an edge; the ones smaller than min_deduction are not deducted (kept in the quantity by the server)
      ops = []
      if ribbon
        two = %w[a b].map { |sd| mt_side_openings(faces, ribbon[sd], idx, normals, pos, ribbon['t']).sort.reverse }
        # the side that is measured, or the mean of both
        ops = if facing then two[facing == 'a' ? 0 : 1]
              elsif two[0].size == two[1].size then two[0].zip(two[1]).map { |x, y| (x + y) / 2.0 }
              else two.max_by(&:size)
              end
      elsif thin && surf
        pick = one_sided ? 0 : (side_a <= side_b ? 1 : -1)
        faces.each_with_index do |f, i|
          c = dot(normals[i], n)
          next unless c.abs > 0.99 && (pick.zero? || (c > 0) == (pick > 0))
          ops.concat(mt_holes(faces, i, idx, normals, pos, t))
          mt_notches(f.outer_loop, pos, u, v, lo1, hi1, lo2, hi2).each { |x| ops << x * IN2_TO_M2 }
        end
      end
      unless ops.empty?
        small = ops.select { |x| x < ctx['min_ded'] - 1e-6 }
        targets = ['os']
        targets << 'op' if in_plan
        targets << 'ow' if ribbon || (upright && !curved)
        targets.each do |pfx|
          a["#{pfx}_n"] += ops.size
          a["#{pfx}_a"] += ops.inject(0.0) { |s, x| s + x }
          a["#{pfx}_sn"] += small.size
          a["#{pfx}_sa"] += small.inject(0.0) { |s, x| s + x }
        end
      end

      # ---- length: a straight piece its longest size; a board running up a slope (a stair skirting) its side over its
      # width across the slope; a run that turns (Follow Me round a room, a skirting with returns) the length of its
      # path, from the outline of its plan (and its plan area, for a solid: path + width = half the outline)
      h = zmax - zmin
      dims = [t, su, sv]
      li = (0..2).max_by { |i| dims[i] }
      # a short nib of skirting: along the wall (a taller piece on the tag, a trim up a jamb, keeps its longest size)
      li = 1 if thin && upright && !curved && code == 'SK' && su > FLAT_TOL && sv <= 300 / 25.4
      len = dims[li]
      ax = [n, u, v][li]
      rlo = [lo0, lo1, lo2][li]
      rhi = [hi0, hi1, hi2][li]
      straight = true
      board = thin && upright && !curved
      if board && ud.z.abs > 0.1 && ud.z.abs < 0.995 && hi[4] - lo[4] > FLAT_TOL && hi[3] - lo[3] > 3 * (hi[4] - lo[4])
        len = one / IN2_TO_M2 / (hi[4] - lo[4])
        ax = ud
        rlo = lo[3]
        rhi = hi[3]
      elsif !board && h > FLAT_TOL && h <= 0.5 * [xmax - xmin, ymax - ymin].max
        half = horiz / IN2_TO_M2 / (2 * h)
        path = if closed && vol > 0
                 disc = half * half - 4 * vol / h
                 (half + Math.sqrt([disc, 0.0].max)) / 2.0
               elsif !closed && nonvert < 0.02 * side
                 2 * half # a ribbon: one face along the path
               else
                 half > 1.1 * len ? half : nil
               end
        if path && path > 1.01 * len
          len = path
          straight = false
        end
      end
      c0 = Geom::Point3d.new((xmin + xmax) / 2.0, (ymin + ymax) / 2.0, (zmin + zmax) / 2.0)
      if obj && straight
        (ctx['runs'][[key, room, obj]] ||= []) << [ax, rlo, rhi, c0, len]
      else
        a['length'] += len * IN_TO_MM / 1000.0
      end
      if thin && owner && owner.get_attribute('su_mcp', 'part') == 'reveal'
        a['reveal'] += one # a lining create_room put in an opening: a reveal, whichever way it lies
      elsif ribbon
        a['sheet'] += one
        a['wall'] += one
      elsif thin
        if upright && curved && !open_skin
          one = side / 2.0
          a['not_straight'] << label.call if a['not_straight'].size < 10
        elsif upright && curved # a skin: every upright face, once
          one = faces.each_index.inject(0.0) { |s, i| !strip[i] && normals[i].z.abs < 0.17 ? s + areas[i] : s }
        end
        a['sheet'] += one
        if upright
          a['wall'] += one
        elsif a['not_upright'].size < 10
          a['not_upright'] << label.call
        end
        if !curved && !flat && side_a > 0 && side_b > 0 && (side_a - side_b).abs > 0.02 * [side_a, side_b].max &&
           a['uneven'].size < 10
          a['uneven'] << label.call.merge('sides_m2' => [side_a.round(2), side_b.round(2)])
        end
      elsif wrapped
        a['sheet'] += wrap
        a['wall'] += wrap
        a['wrapped'] << label.call if a['wrapped'].size < 10
      elsif a['not_thin'].size < 10
        a['not_thin'] << label.call
      end

      # ---- the same piece twice (a finish drawn over another one): same category, same place, same size
      total = areas.inject(0.0) { |s, x| s + x }
      if total > 0.02
        r2 = lambda { |x| (to_mm(x) / 2.0).round }
        cnt = pos.size.to_f
        dk = [code || key, r2.call(sx / cnt), r2.call(sy / cnt), r2.call(sz / cnt), r2.call(xmax - xmin),
              r2.call(ymax - ymin), r2.call(zmax - zmin), faces.size]
        first = ctx['boxes'][dk]
        if first
          a['overlap_n'] += 1
          a['overlap'] << label.call.merge('on' => first) if a['overlap'].size < 10
        else
          ctx['boxes'][dk] = label.call
        end
      end
      # walls remembered for the doors and windows standing in them (mt_uncut)
      inv = begin
        tr.inverse
      rescue ArgumentError
        nil # SketchUp 2026 raises on an object squeezed flat (scale 0)
      end
      if inv && thin && upright && !curved && one > 0.5 && !ctx['open_codes'].include?(code) &&
         (ctx['walls'].size < 5000 || !(ctx['capped']['walls'] = true))
        ctx['walls'] << { 'acc' => a, 'label' => label.call, 'n' => n, 'lo0' => lo0, 'hi0' => hi0, 'u' => u, 'lo1' => lo1, 'hi1' => hi1,
                          'v' => v, 'lo2' => lo2, 'hi2' => hi2, 'inv' => inv,
                          'faces' => (0...faces.size).select { |i| dot(normals[i], n).abs > 0.99 }.map { |i| [faces[i], dot(pos[faces[i].vertices.first], n)] } }
      end
      if inv && ribbon && !ctx['open_codes'].include?(code)
        %w[a b].map { |sd| ribbon[sd] }.max_by { |l| l.inject(0.0) { |s, i| s + areas[i] } }.each do |i|
          next unless areas[i] > 0.1 && (ctx['walls'].size < 5000 || !(ctx['capped']['walls'] = true))
          al, az, s0, s1, z0, z1 = mt_flat(faces[i], normals[i], pos)
          off = dot(pos[faces[i].vertices.first], normals[i])
          ctx['walls'] << { 'acc' => a, 'label' => label.call, 'n' => normals[i], 'lo0' => off - ribbon['t'], 'hi0' => off + ribbon['t'],
                            'u' => al, 'lo1' => s0, 'hi1' => s1, 'v' => az, 'lo2' => z0, 'hi2' => z1, 'inv' => inv, 'faces' => [[faces[i], off]] }
        end
      end
      if ctx['detail'] && (a['pieces'].size < 300 || !(ctx['capped']['pieces'] = true))
        a['pieces'] << label.call.merge(
          'upright' => upright, 'thin' => thin, 'closed' => closed, 'one_side_m2' => one.round(4),
          'openings_m2' => ops.map { |x| x.round(4) }, 'up_m2' => up.round(4), 'down_m2' => down.round(4),
          'rise_up_m2' => ru.round(4), 'rise_down_m2' => rd.round(4), 'sides_m2' => (box_low + box_tall).round(4),
          'reveal_m2' => reveal.round(4), 'length_m' => (len * IN_TO_MM / 1000.0).round(4)
        )
      end
      return unless standalone
      a['loose_faces'] += faces.size
      a['elev'] += upright ? su * sv * IN2_TO_M2 : 0.0
    end

    # Straight runs of one object: parallel parts that overlap along their length and lie within RUN_GAP of each
    # other count once, the longest, when one sits on the other (a skirting board and its cap, a shoe in front of it:
    # their heights differ) or is packed against it; two boards side by side at the same height (both faces of a wall
    # end) are two runs. Separate runs are added up.
    def self.mt_finish_runs(ctx)
      ctx['runs'].each do |(key, room, _obj), runs|
        kept = []
        runs.sort_by { |r| -r[4] }.each do |r|
          ax, lo, hi, c0 = r
          dup = kept.any? do |k|
            kax, klo, khi, kc = k
            cs = dot(ax, kax)
            next false unless cs.abs > 0.99
            # r's interval on k's axis
            a1 = lo * cs
            b1 = hi * cs
            rlo = [a1, b1].min
            rhi = [a1, b1].max
            over = [rhi, khi].min - [rlo, klo].max
            next false unless over > 0.5 * [hi - lo, khi - klo].min
            d = c0 - kc
            along = dot(d, kax)
            px = d.x - kax.x * along
            py = d.y - kax.y * along
            pz = d.z - kax.z * along
            next false unless Math.sqrt(px * px + py * py + pz * pz) < RUN_GAP
            pz.abs > FLAT_TOL * 6 || Math.sqrt(px * px + py * py) < RUN_PACK
          end
          kept << r unless dup
        end
        mt_acc(ctx, key, room)['length'] += kept.inject(0.0) { |s, r| s + r[4] } * IN_TO_MM / 1000.0
      end
    end

    # Doors and windows standing in a wall piece that is not cut there: the opening is not deducted from that wall.
    def self.mt_uncut(ctx)
      ctx['doors'].each do |dr|
        c = dr['c']
        ctx['walls'].each do |w|
          s0 = dot(c, w['n'])
          next unless s0 > w['lo0'] - RUN_GAP && s0 < w['hi0'] + RUN_GAP
          s1 = dot(c, w['u'])
          s2 = dot(c, w['v'])
          next unless s1 > w['lo1'] && s1 < w['hi1'] && s2 > w['lo2'] && s2 < w['hi2']
          inside = w['faces'].any? do |f, off|
            next false unless f.valid?
            k = s0 - off
            q = Geom::Point3d.new(c.x - w['n'].x * k, c.y - w['n'].y * k, c.z - w['n'].z * k).transform(w['inv'])
            f.classify_point(q) == Sketchup::Face::PointInside
          end
          next unless inside
          list = w['acc']['uncut']
          list << { 'id' => dr['id'], 'name' => dr['name'], 'tag' => dr['tag'], 'wall' => w['label'] } if list.size < 10
          w['acc']['uncut_n'] += 1
          break
        end
      end
    end

    # ------------------------------------------------------------------
    # Modelling commands (each command = 1 Undo step)
    # ------------------------------------------------------------------
    def self.cmd_create_box(p)
      w = mm(p['width']); d = mm(p['depth']); h = mm(p['height'])
      raise ArgumentError, 'width, depth, height must be > 0 (mm)' unless w > 0 && d > 0 && h > 0
      o = point(p['origin'] || [0, 0, 0])
      existed = material_existed?(p)
      with_operation('create_box') do |m|
        g = m.active_entities.add_group
        pts = [o, o.offset([w, 0, 0]), o.offset([w, d, 0]), o.offset([0, d, 0])]
        f = g.entities.add_face(pts)
        f.reverse! if f.normal.z < 0
        f.pushpull(h)
        apply_common(g, p)
        create_result(g, p, existed)
      end
    end

    # Draw 1 face from a polygon (mm), optional pushpull (mm) to make a solid.
    def self.cmd_create_shape(p)
      pts = Array(p['points']).map { |a| point(a) }
      raise ArgumentError, 'At least 3 points required' if pts.size < 3
      existed = material_existed?(p)
      with_operation('create_shape') do |m|
        g = m.active_entities.add_group
        f = g.entities.add_face(pts)
        raise 'Could not create a face (are the points coplanar?)' if f.nil?
        if p['pushpull'] && p['pushpull'].to_f != 0
          f.reverse! if f.normal.z < 0
          f.pushpull(mm(p['pushpull']))
        end
        apply_common(g, p)
        create_result(g, p, existed)
      end
    end

    # close_face=true: create a face from the points (SketchUp generates the closed edges itself); if no face can be
    # created (not coplanar) only a closed polyline is drawn. Reports face_created. (add_face(edge array) is not used: SketchUp may delete the whole group.)
    def self.cmd_create_lines(p)
      pts = Array(p['points']).map { |a| point(a) }
      raise ArgumentError, 'At least 2 points required' if pts.size < 2
      close = p['close_face'] ? true : false
      ring = pts.size > 3 && pts.first == pts.last ? pts[0...-1] : pts
      with_operation('create_lines') do |m|
        g = m.active_entities.add_group
        face = nil
        if close && ring.size >= 3
          face = begin
            g.entities.add_face(ring)
          rescue StandardError
            nil
          end
          g.entities.add_edges(ring + [ring.first]) unless face
        else
          g.entities.add_edges(pts)
        end
        apply_common(g, p)
        s = create_result(g, p, false)
        s['face_created'] = face ? true : false if close
        s
      end
    end

    def self.cmd_insert_component(p)
      path = p['path'].to_s
      existed = material_existed?(p)
      with_operation('insert_component') do |m|
        defn = if !path.empty?
                 raise ArgumentError, "File not found: #{path}" unless File.exist?(path)
                 m.definitions.load(path)
               else
                 named(m.definitions, p['definition']) || raise(ArgumentError, "Definition '#{p['definition']}' not found")
               end
        tr = Geom::Transformation.new(point(p['position'] || [0, 0, 0]))
        if p['rotation_deg'] && p['rotation_deg'].to_f != 0
          tr = tr * Geom::Transformation.rotation(ORIGIN, Z_AXIS, p['rotation_deg'].to_f.degrees)
        end
        inst = m.active_entities.add_instance(defn, tr)
        apply_common(inst, p)
        create_result(inst, p, existed)
      end
    end

    # translate [dx,dy,dz] mm; rotate_deg around the Z axis at pivot (mm); scale is a uniform factor.
    def self.cmd_transform_entities(p)
      ents = find_entities(p)
      with_operation('transform') do |m|
        tr = Geom::Transformation.new
        pivot = p['pivot'] ? point(p['pivot']) : nil
        if p['scale'] && p['scale'].to_f != 1 && p['scale'].to_f > 0
          sp = pivot || ents.first.bounds.center
          tr = Geom::Transformation.scaling(sp, p['scale'].to_f) * tr
        end
        if p['rotate_deg'] && p['rotate_deg'].to_f != 0
          rp = pivot || ents.first.bounds.center
          axis = p['axis'] ? Geom::Vector3d.new(*p['axis'].map(&:to_f)) : Z_AXIS
          tr = Geom::Transformation.rotation(rp, axis, p['rotate_deg'].to_f.degrees) * tr
        end
        if p['translate']
          t = p['translate']
          tr = Geom::Transformation.translation(Geom::Vector3d.new(mm(t[0]), mm(t[1]), mm(t[2] || 0))) * tr
        end
        m.active_entities.transform_entities(tr, ents)
        ents.map { |e| entity_summary(e) }
      end
    end

    def self.cmd_set_material(p)
      ents = find_entities(p)
      existed = !named(model.materials, p['material']).nil?
      update = p['update_existing'] == true
      with_operation('set_material') do |_m|
        mat = get_material(p['material'], p['color'], update)
        raise ArgumentError, 'Missing material name' unless mat
        ents.each do |e|
          e.material = mat if e.respond_to?(:material=)
          e.back_material = mat if p['back_too'] && e.respond_to?(:back_material=)
        end
        has_color = p['color'] && !p['color'].to_s.empty?
        inner = ents.inject(0) do |n, e|
          next n unless e.is_a?(Sketchup::Group) || e.is_a?(Sketchup::ComponentInstance)
          n + e.definition.entities.grep(Sketchup::Face).count { |f| f.material }
        end
        h = { 'material' => utf8(mat.display_name), 'count' => ents.size,
              'material_existed' => existed, 'color_applied' => (has_color && (!existed || update)) ? true : false }
        if has_color && existed && !update
          h['note'] = 'The material already exists, so its color was NOT changed (to avoid affecting every object that uses it). ' \
                      'To recolor the material itself, call again with update_existing=true.'
        end
        if inner > 0
          h['inner_faces_with_own_material'] = inner
          h['note_inner'] = "#{inner} faces inside groups/components have their own material and keep their color."
        end
        h
      end
    end

    # Create several tags in one Undo step, each with an optional folder (SketchUp 2021+) and color.
    # tags = [{'name' => 'FL-01 ...', 'color' => [r, g, b], 'folder' => 'FL Floor finishes', 'folder_code' => 'FL'}, ...]
    # An existing tag keeps its folder and color unless update_existing is true.
    def self.cmd_create_tags(p)
      list = Array(p['tags'])
      raise ArgumentError, 'tags must be a non-empty list' if list.empty?
      update = p['update_existing'] ? true : false
      with_operation('create_tags') do |m|
        out = list.map do |t|
          t = { 'name' => t } unless t.is_a?(Hash)
          name = t['name'].to_s.strip
          raise ArgumentError, 'Every tag needs a name' if name.empty?
          tag = named(m.layers, name)
          created = tag.nil?
          tag ||= m.layers.add(nfc(name))
          color_done, folder_done = created || update ? style_tag(tag, t) : [false, false]
          h = { 'name' => utf8(tag.name), 'created' => created, 'color_applied' => color_done, 'folder_applied' => folder_done }
          h['folder'] = utf8(tag.folder.name) if tag.respond_to?(:folder) && tag.folder
          h
        end
        r = { 'tags' => out, 'created' => out.count { |h| h['created'] }, 'folders_supported' => folders_supported? }
        r['note'] = 'Tag folders need SketchUp 2021 or later: the tags were created without folders.' unless folders_supported?
        r
      end
    end

    # Put existing entities into a new group, e.g. a room ("Living room", no tag) holding its finishes and items.
    # The entities must be in the context being edited (model.active_entities): SketchUp's add_group is only
    # reliable there. One Undo step.
    def self.cmd_make_group(p)
      raise ArgumentError, 'entity_ids are required' if Array(p['entity_ids']).empty?
      ents = find_entities(p)
      act = model.active_entities
      ents.each do |e|
        next if e.parent == act.parent
        raise ArgumentError, "Entity #{e.entityID} is not in the context being edited (it is inside another group/component); " \
                             'close the group being edited or pick entities at the same level'
      end
      with_operation('make_group') do |_m|
        g = act.add_group(ents.uniq)
        g.name = p['name'].to_s if p['name'] && !p['name'].to_s.empty?
        # no tag given: Untagged (a room), never the tag that happens to be active in SketchUp
        g.layer = get_tag(p['tag'], p['tag_style']) || model.layers[0]
        entity_summary(g).merge('grouped' => ents.uniq.size)
      end
    end

    def self.cmd_set_tag(p)
      ents = find_entities(p)
      with_operation('set_tag') do |_m|
        tag = get_tag(p['tag'], p['tag_style'])
        raise ArgumentError, 'Missing tag name' unless tag
        ents.each { |e| e.layer = tag if e.respond_to?(:layer=) }
        { 'tag' => tag_name(tag), 'count' => ents.size }
      end
    end

    def self.cmd_delete_entities(p)
      raise ArgumentError, 'entity_ids are required for delete' if Array(p['entity_ids']).empty?
      ents = find_entities(p)
      with_operation('delete') do |m|
        m.active_entities.erase_entities(ents)
        { 'deleted' => ents.size }
      end
    end

    def self.cmd_select_entities(p)
      sel = model.selection
      sel.clear if p['clear'] != false
      ids = Array(p['entity_ids'])
      ids.each do |id|
        e = model.find_entity_by_id(id.to_i)
        sel.add(e) if e
      end
      { 'selected' => sel.size }
    end

    # ------------------------------------------------------------------
    # View & export
    # ------------------------------------------------------------------
    VIEW_DIRS = {
      'iso'    => [[-1, -1, 1], Z_AXIS],
      'top'    => [[0, 0, 1], Y_AXIS],
      'bottom' => [[0, 0, -1], Y_AXIS],
      'front'  => [[0, -1, 0], Z_AXIS],
      'back'   => [[0, 1, 0], Z_AXIS],
      'left'   => [[-1, 0, 0], Z_AXIS],
      'right'  => [[1, 0, 0], Z_AXIS]
    }.freeze

    def self.cmd_set_view(p)
      name = (p['view'] || 'iso').to_s
      cfg = VIEW_DIRS[name] or raise ArgumentError, "view must be one of: #{VIEW_DIRS.keys.join(', ')}"
      view = model.active_view
      bb = model.bounds
      target = bb.empty? ? ORIGIN : bb.center
      dist = bb.empty? ? 1000.mm : [bb.diagonal, 1.mm].max * 2
      dir = Geom::Vector3d.new(*cfg[0]); dir.normalize!
      eye = target.offset(dir, dist)
      cam = Sketchup::Camera.new(eye, target, cfg[1])
      cam.perspective = p.key?('perspective') ? (p['perspective'] ? true : false) : (name == 'iso')
      view.camera = cam
      view.zoom_extents if p['zoom_extents'] != false
      view.invalidate
      { 'view' => name, 'perspective' => cam.perspective? }
    end

    # restore_view=true (used by the screenshot tool): change the view temporarily for the capture, then restore the old camera,
    # so the view the user is working in does not change.
    # max_size: longest side (px), keeps the viewport aspect ratio; if absent, width/height are used.
    def self.cmd_export_png(p)
      path = p['path'].to_s
      raise ArgumentError, 'Missing path (e.g. D:/out/view.png)' if path.empty?
      view = model.active_view
      snap = nil
      if p['restore_view'] == true && p['view']
        c = view.camera
        if c.respond_to?(:is_2d?) && c.is_2d?
          raise ArgumentError, '2D/Match Photo camera: the view cannot be restored; omit the view parameter'
        end
        snap = Sketchup::Camera.new(c.eye, c.target, c.up)
        snap.perspective = c.perspective?
        if c.perspective?
          snap.fov = c.fov
        else
          snap.height = c.height
        end
        snap.aspect_ratio = c.aspect_ratio if c.respond_to?(:aspect_ratio) && snap.respond_to?(:aspect_ratio=)
      end
      ensure_parent_dir(path)
      w = h = nil
      ok = false
      started = Time.now - 1
      begin
        cmd_set_view(p) if p['view']
        vw = view.vpwidth
        vh = view.vpheight
        if p['max_size']
          ms = [[p['max_size'].to_i, 64].max, 4096].min
          k = ms.to_f / [vw, vh].max
          w = (vw * k).round
          h = (vh * k).round
        else
          w = (p['width'] || vw).to_i
          h = (p['height'] || vh).to_i
        end
        raise ArgumentError, "Invalid image size: #{w}x#{h}" unless w.between?(1, 16_384) && h.between?(1, 16_384)
        ok = view.write_image(:filename => path, :width => w, :height => h, :antialias => true,
                              :transparent => p['transparent'] ? true : false)
      ensure
        if snap
          view.camera = snap, 0
          view.invalidate
        end
      end
      ok ||= File.exist?(path) && File.size(path) > 0 && File.mtime(path) >= started
      raise IOError, cannot_write(path) unless ok
      { 'ok' => true, 'path' => path, 'exists' => File.exist?(path),
        'size_bytes' => File.exist?(path) ? File.size(path) : 0,
        'width' => w, 'height' => h, 'view' => (p['view'] || 'current').to_s, 'restored' => snap ? true : false }
    end

    def self.cannot_write(path)
      why = if File.exist?(path) && !File.writable?(path)
              'the file is read-only'
            elsif File.exist?(path)
              'the file may be open or locked in another program (for example attached as an image in AutoCAD)'
            else
              'the folder may be read-only, or the name not allowed'
            end
      "SketchUp could not write #{path}: #{why}. Close it there or choose another file name."
    end

    # Formats whose exporters write textures, but only for faces that carry the material themselves.
    BAKE_FORMATS = %w[obj fbx dae 3ds].freeze
    EXPORT_DEFAULTS = { 'obj' => { 'texture_maps' => true, 'triangulated_faces' => true, 'edges' => false } }.freeze

    def self.cmd_export_file(p)
      path = p['path'].to_s
      raise ArgumentError, 'Missing path' if path.empty?
      ensure_parent_dir(path)
      ext = File.extname(path).delete('.').downcase
      opts = { :show_summary => false }
      (EXPORT_DEFAULTS[ext] || {}).merge(p['options'].is_a?(Hash) ? p['options'] : {}).each { |k, v| opts[k.to_sym] = v }
      m = model
      baked = 0
      ok = false
      if p['bake_materials'] != false && BAKE_FORMATS.include?(ext)
        # faces get the material they inherit for the export only: the operation is aborted, the model is unchanged
        m.start_operation('MCP: export (temporary materials)', true)
        begin
          baked = bake_materials(m)
          ok = m.export(path, opts)
        ensure
          m.abort_operation
        end
      else
        ok = m.export(path, opts)
      end
      unless ok && File.exist?(path)
        raise IOError, cannot_write(path) if File.exist?(path)
        raise IOError, "SketchUp did not export #{path}: the #{ext.upcase} exporter may be missing (some formats need SketchUp " \
                       'Pro), or the folder is read-only or the name not allowed.'
      end
      r = { 'ok' => true, 'path' => path, 'format' => ext, 'size_bytes' => File.size(path), 'faces_given_inherited_material' => baked,
            'note' => 'The format follows the file extension (dae, obj, stl, fbx, dwg, dxf, 3ds, ...). Some formats require SketchUp Pro.' }
      if ext == 'fbx' && File.binread(path, 18) != 'Kaydara FBX Binary'
        r['warning'] = 'This FBX file is ASCII: Blender and several other programs only read binary FBX. For Blender, export OBJ ' \
                       '(it comes with its .mtl and texture files).'
      end
      r
    end

    # Exporters give a texture (and UVs) only to faces that carry the material themselves; faces inheriting it from their
    # group or component get none. For an export, the inherited material is put on those faces; an instance used with
    # another material than the other instances of its component is made unique first. Only run inside an operation that
    # is aborted afterwards. Returns the number of faces painted.
    def self.bake_materials(m)
      seen = {}
      bake_split(m.entities, nil, seen, {})
      n = 0
      seen.each_value do |d, mat|
        next unless mat
        d.entities.each do |f|
          next unless f.is_a?(Sketchup::Face)
          if f.material.nil?
            f.material = mat
            n += 1
          end
          f.back_material = mat if f.back_material.nil?
        end
      end
      n
    end

    # Each definition ends up with one inherited material (nil = none), splitting instances first: no face is painted
    # before every split is done, so a copy never inherits paint meant for another instance. One copy per (component,
    # material) is shared by all the instances that need it (300 chairs in two fabrics: one extra component).
    def self.bake_split(ents, inherited, seen, copies)
      ents.to_a.each do |e|
        next unless e.is_a?(Sketchup::Group) || e.is_a?(Sketchup::ComponentInstance)
        mat = e.material || inherited
        d = e.definition
        if seen.key?(d.entityID)
          next if seen[d.entityID][1] == mat
          key = [d.entityID, mat ? mat.entityID : 0]
          if copies[key] && e.is_a?(Sketchup::ComponentInstance)
            e.definition = copies[key]
          else
            e.make_unique
            copies[key] = e.definition
          end
          d = e.definition
          next if seen.key?(d.entityID)
        end
        seen[d.entityID] = [d, mat]
        bake_split(d.entities, mat, seen, copies)
      end
    end

    # ------------------------------------------------------------------
    # export_for_render: an OBJ for Blender and other renderers (metres, Y up, triangulated, texture files, inherited
    # materials given to the faces for the export), plus the cameras of the scenes and the lights (objects tagged LT)
    # as data; the server writes them to cameras.json / lights.json next to the OBJ with an import script.
    # ------------------------------------------------------------------
    RENDER_OBJ_OPTIONS = { 'units' => 'm', 'swap_yz' => true, 'triangulated_faces' => true, 'doublesided_faces' => false,
                           'edges' => false, 'texture_maps' => true }.freeze

    def self.cmd_export_for_render(p)
      dir = p['folder'].to_s
      raise ArgumentError, 'folder is required (e.g. D:/Render/Showroom)' if dir.empty?
      base = p['name'].to_s.strip
      base = utf8(model.title).strip if base.empty?
      base = 'model' if base.empty?
      base = base.gsub(/[\\\/:*?"<>|]/, '_')
      obj = File.join(dir, "#{base}.obj")
      if File.exist?(obj) && p['overwrite'] != true
        raise ArgumentError, "#{obj} already exists: ask the user, then call again with overwrite=true"
      end
      FileUtils.mkdir_p(dir)
      opts = RENDER_OBJ_OPTIONS.merge(p['options'].is_a?(Hash) ? p['options'] : {})
      r = cmd_export_file('path' => obj, 'options' => opts, 'bake_materials' => true)
      only = p['scenes'].is_a?(Array) && !p['scenes'].empty? ? p['scenes'].map { |x| nfc(x) } : nil
      cams = render_cameras(only, p['current_view'] == true)
      { 'obj' => obj, 'mtl' => File.join(dir, "#{base}.mtl"), 'name' => base, 'folder' => dir,
        'faces_given_inherited_material' => r['faces_given_inherited_material'], 'size_bytes' => r['size_bytes'],
        'units' => opts['units'], 'up_axis' => opts['swap_yz'] ? 'Y' : 'Z', 'cameras' => cams, 'lights' => render_lights,
        'missing_scenes' => only ? only - model.pages.map { |pg| nfc(pg.name) } : [] }
    end

    # One camera per scene (and the current view when asked, or when there is no scene): eye/target in mm in SketchUp
    # axes (Z up), vertical field of view in degrees, the effective aspect ratio and the tags the scene hides.
    def self.render_cameras(only, current)
      view = model.active_view
      vp = view.vpheight > 0 ? view.vpwidth.to_f / view.vpheight : 1.5
      cam = lambda do |name, c, hidden|
        aspect = c.respond_to?(:aspect_ratio) && c.aspect_ratio.to_f > 0 ? c.aspect_ratio.to_f : vp
        fov = nil
        if c.perspective?
          fov = c.fov.to_f
          # a horizontal field of view (Camera#fov_is_height? false) becomes the vertical one
          fov = 2 * Math.atan(Math.tan(fov * Math::PI / 360) / aspect) * 180 / Math::PI if c.respond_to?(:fov_is_height?) && !c.fov_is_height?
        end
        { 'name' => name, 'eye' => pt_mm(c.eye).map { |v| v.round(1) }, 'target' => pt_mm(c.target).map { |v| v.round(1) },
          'up' => c.up.to_a.map { |v| v.round(6) }, 'fov' => fov && fov.round(3), 'perspective' => c.perspective? ? true : false,
          'height_mm' => c.perspective? ? nil : to_mm(c.height).round(1), 'aspect' => aspect.round(4), 'hidden_tags' => hidden }
      end
      out = []
      pages = model.pages.select { |pg| only.nil? || only.include?(nfc(pg.name)) }
      pages.each { |pg| out << cam.call(utf8(pg.name), pg.camera, (pg.layers || []).map { |l| utf8(l.name) }) } # layers: nil when the scene does not keep tag visibility
      if current || out.empty?
        out << cam.call('Current view', view.camera, model.layers.reject(&:visible?).map { |l| utf8(l.name) })
      end
      out
    end

    # Light fittings: the objects tagged LT (one per fitting, as interior_takeoff counts them), in mm.
    def self.render_lights
      ctx = light_ctx.merge('objs' => [], 'kids' => {})
      dc_walk(model.entities, IDENTITY, nil, [], ctx, '', nil, true, [])
      ctx['objs'].select { |o| o['code'] == 'LT' }.map do |o|
        a = o['ax'][((0..2).to_a - [o['up']]).first] # plan_size[0] runs along this axis
        { 'name' => o['name'], 'tag' => o['tag'], 'room' => o['room'], 'center' => pt_mm(o['c']).map { |v| v.round(1) },
          'plan_size' => o['plan'].map { |v| to_mm(v).round(1) }, 'yaw' => (Math.atan2(a.y, a.x) * 180 / Math::PI).round(2),
          'bottom' => to_mm(o['zmin']).round(1), 'top' => to_mm(o['zmax']).round(1) }
      end
    end

    # ------------------------------------------------------------------
    # export_web_walk: the visible model as glTF 2.0 (model/scene.gltf + scene.bin + tex/) for the web viewer the server
    # writes next to it. Metres, Y up. Geometry is merged by material in world space (few draw calls); a component placed
    # WW_INSTANCE_MIN times or more is written once and placed with EXT_mesh_gpu_instancing (unless a placement is mirrored
    # or sheared: those are merged like the rest). Faces get the material they inherit; an inherited texture is mapped at
    # its model size. Each object under a door tag (code DR, or a tag named door / cua, as in "A-Cua") is written as its
    # own node marked 'door': the viewer lets the visitor through and opens it. Nothing in the model is changed. Also returns the cameras of the scenes, the rooms, the LT lights and the sun.
    # lightmap=true: every face also gets its own rectangle in one square atlas (TEXCOORD_1), laid flat on its plane at
    # one texel density for the whole model, for lighting baked afterwards (Blender); instancing is then off.
    # ------------------------------------------------------------------
    WW_INCH = 0.0254
    WW_INSTANCE_MIN = 4
    WW_INSTANCE_TRIS = 12
    # what is tagged as one of these is not a door, whatever its shape (a glass wall, a panel, a headboard)
    WW_NOT_DOOR = %w[FL SK WL PA CL CO WN GL JN FN LT SN EQ CU DE].freeze

    def self.cmd_export_web_walk(p)
      dir = p['folder'].to_s
      raise ArgumentError, 'folder is required (e.g. D:/Web/Showroom)' if dir.empty?
      closed_model!
      mdir = File.join(dir, 'model')
      gltf = File.join(mdir, 'scene.gltf')
      if File.exist?(gltf) && p['overwrite'] != true
        raise ArgumentError, "#{gltf} already exists: ask the user, then call again with overwrite=true"
      end
      FileUtils.mkdir_p(File.join(mdir, 'tex'))
      st = { 'ctx' => { 'hidden' => false, 'shown' => {} }, 'mats' => {}, 'mat_list' => [], 'images' => [], 'world' => {},
             'door_list' => [], 'defs' => {}, 'kids' => {}, 'tris' => {}, 'own' => {}, 'count' => Hash.new(0), 'dir' => mdir, 'doors' => {},
             'instancing' => p['instancing'] != false, 'coded' => 0 }
      if p['lightmap'] == true # every surface gets its own place in the lightmap: nothing can be instanced
        size = (p['lightmap_size'] || 4096).to_i
        raise ArgumentError, 'lightmap_size must be 1024, 2048, 4096 or 8192' unless [1024, 2048, 4096, 8192].include?(size)
        st['lm'] = { 'size' => size, 'max' => (p['lightmap_density'] || 40).to_f, 'charts' => [] }
        st['instancing'] = false
      end
      ww_kids(model.entities, st, nil).each { |d, n| st['count'][d] += n }
      ww_collect(model.entities, IDENTITY, nil, 'solid', st['world'], st, true)
      stats = ww_write(st, gltf)
      # textures of an earlier export that this one does not use would be uploaded with the folder
      used = st['images'].map { |im| File.basename(im['uri']) }
      Dir.entries(File.join(mdir, 'tex')).each do |f|
        next if f !~ /\At\d{2,}_/ || used.include?(utf8(f))
        begin
          File.delete(File.join(mdir, 'tex', f))
        rescue SystemCallError
          nil
        end
      end
      only = p['scenes'].is_a?(Array) && !p['scenes'].empty? ? p['scenes'].map { |x| nfc(x) } : nil
      # a component's own faces only: what its nested components hold is listed under their names
      heavy = st['count'].map { |d, n| [utf8(d.name), ww_tris(d, st) && st['own'][d], n] }.select { |x| x[1] * x[2] >= 2000 }
                         .sort_by { |x| -x[1] * x[2] }.first(8)
                         .map { |x| { 'component' => x[0], 'triangles' => x[1], 'placements' => x[2] } }
      rooms = begin
        rs, = rooms_of_model(light_ctx.merge('objs' => [], 'kids' => {}))
        rs.reject { |r| r['bounds'].empty? }.map do |r|
          { 'name' => r['name'], 'level' => r['level'], 'min' => pt_mm(r['bounds'].min), 'max' => pt_mm(r['bounds'].max) }
        end
      rescue StandardError
        []
      end
      lights = begin
        render_lights
      rescue StandardError
        []
      end
      si = model.shadow_info
      sun = si['SunDirection']
      { 'folder' => dir, 'gltf' => gltf, 'title' => utf8(model.title), 'stats' => stats, 'heavy_components' => heavy,
        'cameras' => render_cameras(only, p['current_view'] == true), 'rooms' => rooms, 'lights' => lights,
        'sun' => sun ? sun.to_a.map { |v| v.to_f.round(5) } : nil, 'north_angle' => si['NorthAngle'].to_f,
        'bounds_mm' => bounds_mm(model.bounds),
        'missing_scenes' => only ? only - model.pages.map { |pg| nfc(pg.name) } : [] }
    end

    # Visible groups and components below some entities, deep: {definition => placements}. Kept per definition.
    def self.ww_kids(ents, st, defn)
      return st['kids'][defn] if defn && st['kids'][defn]
      out = Hash.new(0)
      st['kids'][defn] = out if defn # a definition cannot hold itself, but never loop
      ents.each do |e|
        next unless mt_container?(e) && mt_visible?(e, st['ctx'])
        d = e.definition
        out[d] += 1
        ww_kids(d.entities, st, d).each { |k, n| out[k] += n }
      end
      out
    end

    # Triangles of one placement of a definition, deep (counted from the loops, without building the meshes).
    def self.ww_tris(d, st)
      return st['tris'][d] if st['tris'][d]
      st['tris'][d] = 0
      own = 0
      n = 0
      d.entities.each do |e|
        if e.is_a?(Sketchup::Face)
          own += e.loops.inject(0) { |s, l| s + l.vertices.size } + 2 * (e.loops.size - 1) - 2 unless e.hidden?
        elsif mt_container?(e) && mt_visible?(e, st['ctx'])
          n += ww_tris(e.definition, st)
        end
      end
      st['own'][d] = own
      st['tris'][d] = n + own
    end

    # The box of a component that has the shape of a door leaf or of a gate, in a model whose doors carry no tag:
    # upright, at most 0.1 m thick, 1.9 to 3.2 m tall and 0.6 to 1.25 m wide (a leaf) or 0.9 to 1.9 m tall and 0.7 to
    # 4.6 m wide (a gate, taken whole with its frame: a wide one slides). nil for anything else. The box is the object's own (corner and three edges, glTF axes).
    def self.ww_guess_door(d, wt)
      db = d.bounds
      return nil if db.empty?
      c0 = db.corner(0).transform(wt)
      edges = [1, 2, 4].map { |i| db.corner(i).transform(wt) - c0 }
      sizes = edges.map { |v| v.length.to_f * WW_INCH }
      return nil if sizes.min < 1e-6 || sizes.min > 0.1
      up = [0, 1, 2].max_by { |i| edges[i].z.to_f.abs * WW_INCH / sizes[i] }
      return nil if edges[up].z.to_f.abs * WW_INCH / sizes[up] < 0.97
      h = sizes[up]
      w = ([0, 1, 2] - [up]).map { |i| sizes[i] }.max
      return nil unless (h >= 1.9 && h <= 3.2 && w >= 0.6 && w <= 1.25) || (h >= 0.9 && h < 1.9 && w >= 0.7 && w <= 4.6)
      g = lambda { |v| [(v.x.to_f * WW_INCH).round(4), (v.z.to_f * WW_INCH).round(4), (-v.y.to_f * WW_INCH).round(4)] }
      { 'o' => g.call(c0), 'x' => g.call(edges[0]), 'y' => g.call(edges[1]), 'z' => g.call(edges[2]) }
    end

    # Does a component hold a door (by tag, name or shape) somewhere inside? Such a component is not instanced: its
    # doors must become nodes of their own.
    def self.ww_has_door?(d, st)
      c = (st['has_door'] ||= {})
      return c[d] if c.key?(d)
      c[d] = false
      c[d] = d.entities.any? do |k|
        next false unless mt_container?(k) && mt_visible?(k, st['ctx'])
        ww_door?(k, st) || !ww_guess_door(k.definition, k.transformation).nil? || ww_has_door?(k.definition, st)
      end
    end

    # A door leaf is its own node, in world space, so the viewer can swing or slide it. A door-tagged object wider than
    # a door (all the doors of a house in one group) is taken apart: each object inside it is looked at in turn, and
    # its loose faces stay part of the building.
    def self.ww_door_split(name, d, wt, mat, sink, st, depth)
      kids = d.entities.select { |k| mt_container?(k) && mt_visible?(k, st['ctx']) }
      db = d.bounds
      # the object's own box in the world (it may stand at any angle): corner, and its three edges, in glTF axes
      g = lambda { |v| [(v.x.to_f * WW_INCH).round(4), (v.z.to_f * WW_INCH).round(4), (-v.y.to_f * WW_INCH).round(4)] }
      obb = nil
      sizes = [0.0, 0.0, 0.0]
      walkable = false
      unless db.empty?
        c0 = db.corner(0).transform(wt)
        edges = [1, 2, 4].map { |i| db.corner(i).transform(wt) - c0 }
        sizes = edges.map { |v| v.length.to_f * WW_INCH }
        obb = { 'o' => g.call(c0), 'x' => g.call(edges[0]), 'y' => g.call(edges[1]), 'z' => g.call(edges[2]) }
        if sizes.min > 1e-6
          # a panel a person could walk through: upright, 1.8 m or taller, 0.55 to 4.6 m wide, at most 0.2 m thick
          up = [0, 1, 2].max_by { |i| edges[i].z.to_f.abs * WW_INCH / sizes[i] }
          flat = ([0, 1, 2] - [up]).map { |i| sizes[i] }.sort
          walkable = edges[up].z.to_f.abs * WW_INCH / sizes[up] >= 0.95 && sizes[up] >= 1.8 && flat[1] >= 0.55 &&
                     flat[1] <= 4.6 && flat[0] <= 0.2
        end
      end
      # one leaf: a thin panel (whatever is inside it moves with it), or something with nothing inside to take apart
      panel = sizes.min <= 0.16 && sizes.max <= 4.6
      if kids.empty? || panel || depth >= 5
        unless walkable # a frame, a sill, a handle: part of the building, not something to open
          ww_collect(d.entities, wt, mat, 'solid', sink, st, false)
          return
        end
        leaf = { 'name' => name, 'prims' => {}, 'obb' => obb }
        st['door_list'] << leaf
        ww_collect(d.entities, wt, mat, 'door', leaf['prims'], st, false)
        return
      end
      nx = nil
      d.entities.each do |f|
        next unless f.is_a?(Sketchup::Face) && !f.hidden? && layer_shown?(f.layer, st['ctx'])
        nx ||= ww_normal_xf(wt)
        ww_face(f, wt, nx, mat, 'solid', sink, st)
      end
      kids.each do |k|
        kd = k.definition
        ww_door_split(utf8(k.name.to_s.empty? ? kd.name : k.name), kd, wt * k.transformation, k.material || mat, sink, st, depth + 1)
      end
    end

    # A door by its tag (code DR, or a tag named door / cua, as in "A-Cua") or, in a model without such tags, by the
    # name of the component or of the placed object ("cua chinh 1.4m", "Door 900"). Windows ("cua so") are not doors.
    def self.ww_door?(e, st)
      c = st['doors']
      l = e.layer
      unless untagged?(l)
        c[l] = ww_door_name?(l.name) || tag_code(utf8(l.name))[0] == 'DR' unless c.key?(l)
        return true if c[l]
      end
      d = e.definition
      c[d] = !d.group? && ww_door_name?(d.name) unless c.key?(d)
      c[d] || (!e.name.to_s.empty? && ww_door_name?(e.name))
    end

    def self.ww_door_name?(name)
      n = nfc(name).downcase
      return false if n =~ /window|cua\s*so|c\u1EEDa\s*s\u1ED5/
      n =~ /(\A|[^a-z])(doors?|cua|c\u1EEDa)(\z|[^a-z\u00C0-\u1EF9])/ ? true : false
    end

    # Faces go to sink ({[material index, category] => batch}) in the space tr leads to; top: sink is the world.
    def self.ww_collect(ents, tr, inherited, cat, sink, st, top)
      nx = nil
      ents.each do |e|
        if e.is_a?(Sketchup::Face)
          next if e.hidden? || !layer_shown?(e.layer, st['ctx'])
          nx ||= ww_normal_xf(tr)
          ww_face(e, tr, nx, inherited, cat, sink, st)
        elsif mt_container?(e)
          next unless mt_visible?(e, st['ctx'])
          d = e.definition
          mat = e.material || inherited
          ecat = cat == 'door' || ww_door?(e, st) ? 'door' : cat
          coded = !untagged?(e.layer) && WW_NOT_DOOR.include?(tag_code(utf8(e.layer.name))[0])
          st['coded'] += 1 if coded
          wt = tr * e.transformation
          trs = nil
          if top && st['instancing'] && st['count'][d] >= WW_INSTANCE_MIN && ww_tris(d, st) >= WW_INSTANCE_TRIS &&
             !ww_has_door?(d, st)
            trs = ww_trs(wt)
          end
          guess = top && ecat != 'door' && st['coded'] == 0 ? ww_guess_door(d, wt) : nil
          if guess
            # no door tag, but the shape of a door leaf or a gate: its own node; the viewer checks that a person
            # could walk through there before it lets the visitor open it
            leaf = { 'name' => utf8(e.name.to_s.empty? ? d.name : e.name), 'prims' => {}, 'obb' => guess, 'guess' => true }
            st['door_list'] << leaf
            ww_collect(d.entities, wt, mat, 'door', leaf['prims'], st, false)
          elsif top && ecat == 'door' && cat != 'door'
            ww_door_split(utf8(e.name.to_s.empty? ? d.name : e.name), d, wt, mat, sink, st, 0)
          elsif trs
            key = [d, mat, ecat]
            rec = st['defs'][key]
            unless rec
              rec = st['defs'][key] = { 'name' => utf8(d.name), 'cat' => ecat, 'prims' => {}, 'trs' => [] }
              ww_collect(d.entities, IDENTITY, mat, ecat, rec['prims'], st, false)
            end
            rec['trs'] << trs
          else
            ww_collect(d.entities, wt, mat, ecat, sink, st, top)
          end
          st['coded'] -= 1 if coded
        end
      end
    end

    # Normals follow the cofactor matrix of the transformation (right under non-uniform scale); a mirrored one turns
    # the triangles round. [9 cofactors by row, mirrored?]
    def self.ww_normal_xf(tr)
      a = tr.to_a.map(&:to_f)
      k = [a[5] * a[10] - a[9] * a[6], a[9] * a[2] - a[1] * a[10], a[1] * a[6] - a[5] * a[2],
           a[8] * a[6] - a[4] * a[10], a[0] * a[10] - a[8] * a[2], a[4] * a[2] - a[0] * a[6],
           a[4] * a[9] - a[8] * a[5], a[8] * a[1] - a[0] * a[9], a[0] * a[5] - a[4] * a[1]]
      det = a[0] * k[0] + a[4] * k[1] + a[8] * k[2]
      k << (det < 0)
    end

    def self.ww_face(f, tr, nx, inherited, cat, sink, st)
      own = f.material
      mat = own || inherited || f.back_material
      mi = ww_material(mat, st)
      b = (sink[[mi, cat]] ||= { 'pos' => [], 'nrm' => [], 'uv' => [], 'idx' => [], 'n' => 0 })
      tex = mat ? mat.texture : nil
      mesh = f.mesh(tex ? 5 : 4)
      su = sv = 1.0
      if tex && !own # an inherited texture: the face has no mapping of its own, its UVs are model inches
        su = tex.width.to_f
        sv = tex.height.to_f
        su = 1.0 if su.abs < 1e-9
        sv = 1.0 if sv.abs < 1e-9
      end
      base = b['n']
      pos = b['pos']
      nrm = b['nrm']
      uv = b['uv']
      flip = nx[9]
      sgn = flip ? -1.0 : 1.0
      n = mesh.count_points
      1.upto(n) do |i|
        pt = mesh.point_at(i).transform(tr)
        pos << pt.x.to_f * WW_INCH << pt.z.to_f * WW_INCH << -pt.y.to_f * WW_INCH
        v = mesh.normal_at(i)
        vx = v.x.to_f
        vy = v.y.to_f
        vz = v.z.to_f
        x = (nx[0] * vx + nx[1] * vy + nx[2] * vz) * sgn
        y = (nx[3] * vx + nx[4] * vy + nx[5] * vz) * sgn
        z = (nx[6] * vx + nx[7] * vy + nx[8] * vz) * sgn
        l = Math.sqrt(x * x + y * y + z * z)
        l = 1.0 if l < 1e-12
        nrm << x / l << z / l << -y / l
        next unless tex
        q = mesh.uv_at(i, true)
        w = q.z.to_f
        w = 1.0 if w.abs < 1e-9
        uv << q.x.to_f / w / su << 1.0 - q.y.to_f / w / sv
      end
      idx = b['idx']
      first = idx.size
      mesh.polygons.each do |poly|
        1.upto(poly.size - 2) do |k| # triangles; a larger polygon as a fan
          i0 = poly[0].abs - 1 + base
          i1 = poly[k].abs - 1 + base
          i2 = poly[k + 1].abs - 1 + base
          flip ? (idx << i0 << i2 << i1) : (idx << i0 << i1 << i2)
        end
      end
      b['n'] = base + n
      ww_chart(b, base, n, first, st['lm']) if st['lm']
    end

    # The lightmap chart of one face: its points laid flat on its plane, in metres (ww_pack places it in the atlas).
    def self.ww_chart(b, base, n, first, lm)
      pos = b['pos']
      idx = b['idx']
      nx = ny = nz = 0.0
      t = first
      while t < idx.size # the plane from the triangles of the face (they all turn the same way)
        a = idx[t] * 3
        c = idx[t + 1] * 3
        d = idx[t + 2] * 3
        ux = pos[c] - pos[a]
        uy = pos[c + 1] - pos[a + 1]
        uz = pos[c + 2] - pos[a + 2]
        vx = pos[d] - pos[a]
        vy = pos[d + 1] - pos[a + 1]
        vz = pos[d + 2] - pos[a + 2]
        nx += uy * vz - uz * vy
        ny += uz * vx - ux * vz
        nz += ux * vy - uy * vx
        t += 3
      end
      l = Math.sqrt(nx * nx + ny * ny + nz * nz)
      if l < 1e-12
        nx = 0.0
        ny = 1.0
        nz = 0.0
      else
        nx /= l
        ny /= l
        nz /= l
      end
      # u: across the axis the plane faces least, so a wall's chart stands upright and a floor's follows the axes
      ax = nx.abs
      ay = ny.abs
      az = nz.abs
      if ay >= ax && ay >= az
        ux = 1.0 - nx * nx
        uy = -nx * ny
        uz = -nx * nz
      else
        ux = -ny * nx
        uy = 1.0 - ny * ny
        uz = -ny * nz
      end
      l = Math.sqrt(ux * ux + uy * uy + uz * uz)
      ux /= l
      uy /= l
      uz /= l
      vx = ny * uz - nz * uy
      vy = nz * ux - nx * uz
      vz = nx * uy - ny * ux
      uv = (b['uv2'] ||= [])
      u0 = v0 = Float::INFINITY
      u1 = v1 = -Float::INFINITY
      base.upto(base + n - 1) do |i|
        o = i * 3
        u = pos[o] * ux + pos[o + 1] * uy + pos[o + 2] * uz
        v = pos[o] * vx + pos[o + 1] * vy + pos[o + 2] * vz
        uv << u << v
        u0 = u if u < u0
        u1 = u if u > u1
        v0 = v if v < v0
        v1 = v if v > v1
      end
      lm['charts'] << [uv, base, n, u0, v0, u1 - u0, v1 - v0] if n > 0
    end

    # Rows of charts, tallest first, in a square of size texels at d texels a metre; each chart keeps two texels of
    # margin on every side (the bake spreads into them, so filtering never reaches a neighbour). false when they do not fit. place: the position and inner size go into the chart.
    def self.ww_shelf(charts, size, d, place)
      x = y = row = 0
      charts.each do |c|
        cw = [(c[5] * d).ceil, 1].max + 4
        ch = [(c[6] * d).ceil, 1].max + 4
        return false if cw > size
        if x + cw > size
          x = 0
          y += row
          row = 0
        end
        return false if y + ch > size
        if place
          c[7] = x
          c[8] = y
          c[9] = cw - 4
          c[10] = ch - 4
        end
        x += cw
        row = ch if ch > row
      end
      place ? (y + row).to_f / size : true
    end

    # Places every chart in the atlas at the highest texel density that fits (at most lm['max'] texels a metre) and
    # turns the flat coordinates into atlas coordinates: the points of a chart span the centres of its texels.
    def self.ww_pack(lm)
      size = lm['size']
      charts = lm['charts'].sort_by { |c| -c[6] }
      d = lm['max']
      unless ww_shelf(charts, size, d, false)
        lo = 0.0
        hi = d
        18.times do
          mid = (lo + hi) / 2
          ww_shelf(charts, size, mid, false) ? lo = mid : hi = mid
        end
        d = lo
        if d <= 0.0 || !ww_shelf(charts, size, d, false)
          raise ArgumentError, "The model has too many faces (#{charts.size}) for a lightmap of #{size} px: use a larger lightmap_size or hide small objects."
        end
      end
      fill = ww_shelf(charts, size, d, true)
      charts.each do |uv, base, n, u0, v0, w, h, x, y, cw, ch|
        base.upto(base + n - 1) do |i|
          o = i * 2
          fu = w > 1e-9 ? (uv[o] - u0) / w : 0.5
          fv = h > 1e-9 ? (uv[o + 1] - v0) / h : 0.5
          uv[o] = (x + 2.5 + fu * (cw - 1)) / size
          uv[o + 1] = (y + 2.5 + fv * (ch - 1)) / size
        end
      end
      { 'size' => size, 'texels_per_m' => d.round(2), 'charts' => charts.size, 'rows_used' => fill.round(3) }
    end

    def self.ww_material(mat, st)
      return st['mats'][mat] if st['mats'].key?(mat)
      st['mats'][mat] = st['mat_list'].size
      st['mat_list'] << nil # keeps the index while the texture is written
      st['mat_list'][st['mats'][mat]] = ww_material_json(mat, st)
      st['mats'][mat]
    end

    def self.ww_material_json(mat, st)
      unless mat
        return { 'name' => 'default', 'doubleSided' => true,
                 'pbrMetallicRoughness' => { 'baseColorFactor' => [0.8, 0.8, 0.8, 1.0], 'metallicFactor' => 0.0, 'roughnessFactor' => 0.8 } }
      end
      alpha = mat.alpha.to_f
      pbr = { 'metallicFactor' => 0.0, 'roughnessFactor' => alpha < 0.999 ? 0.08 : 0.7 }
      begin # photoreal materials, SketchUp 2025+
        pbr['roughnessFactor'] = mat.roughness_factor.to_f.round(3) if mat.respond_to?(:roughness_enabled?) && mat.roughness_enabled?
        pbr['metallicFactor'] = mat.metallic_factor.to_f.round(3) if mat.respond_to?(:metallic_enabled?) && mat.metallic_enabled?
      rescue StandardError
        nil
      end
      tex = mat.texture
      img = tex ? ww_texture(mat, tex, st) : nil
      if img
        pbr['baseColorFactor'] = [1.0, 1.0, 1.0, alpha.round(3)]
        pbr['baseColorTexture'] = { 'index' => img }
      else
        c = mat.color
        lin = lambda do |v|
          v /= 255.0
          (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055)**2.4).round(4)
        end
        pbr['baseColorFactor'] = [lin.call(c.red), lin.call(c.green), lin.call(c.blue), alpha.round(3)]
      end
      j = { 'name' => utf8(mat.display_name), 'doubleSided' => true, 'pbrMetallicRoughness' => pbr }
      if alpha < 0.999
        j['alphaMode'] = 'BLEND'
      elsif img && mat.use_alpha?
        j['alphaMode'] = 'MASK'
        j['alphaCutoff'] = 0.5
      end
      j
    end

    # The texture image as a file in model/tex (with the colour shift of a colourised material). Index, or nil.
    def self.ww_texture(mat, tex, st)
      name = File.basename(utf8(tex.filename).tr('\\', '/'))
      ext = File.extname(name).downcase
      ext = '.png' unless %w[.jpg .jpeg .png].include?(ext)
      file = format('t%02d_%s%s', st['images'].size, File.basename(name, '.*').gsub(/[^A-Za-z0-9_-]/, '_')[0, 40], ext)
      path = File.join(st['dir'], 'tex', file)
      ok = begin
        mat.materialType == 2 ? tex.write(path, true) : tex.write(path)
      rescue ArgumentError
        tex.write(path)
      end
      return nil unless ok && File.exist?(path)
      st['images'] << { 'uri' => "tex/#{file}", 'px' => [tex.image_width, tex.image_height], 'bytes' => File.size(path) }
      st['images'].size - 1
    rescue StandardError
      nil
    end

    # Translation, rotation (quaternion x y z w) and scale of a placement in glTF axes; nil when it is mirrored or
    # sheared (EXT_mesh_gpu_instancing cannot hold those).
    def self.ww_trs(wt)
      a = wt.to_a.map(&:to_f)
      w = a[15].abs < 1e-12 ? 1.0 : a[15]
      c = [[a[0], a[1], a[2]], [a[4], a[5], a[6]], [a[8], a[9], a[10]]].map { |v| v.map { |x| x / w } }
      s = c.map { |v| Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) }
      return nil if s.min < 1e-9
      r = [0, 1, 2].map { |i| c[i].map { |x| x / s[i] } }
      dot = lambda { |u, v| u[0] * v[0] + u[1] * v[1] + u[2] * v[2] }
      return nil if dot.call(r[0], r[1]).abs > 1e-4 || dot.call(r[0], r[2]).abs > 1e-4 || dot.call(r[1], r[2]).abs > 1e-4
      cr = [r[0][1] * r[1][2] - r[0][2] * r[1][1], r[0][2] * r[1][0] - r[0][0] * r[1][2], r[0][0] * r[1][1] - r[0][1] * r[1][0]]
      return nil if dot.call(cr, r[2]) < 0
      g = lambda { |v| [v[0], v[2], -v[1]] } # SketchUp axes (Z up) to glTF axes (Y up)
      [[a[12] / w * WW_INCH, a[14] / w * WW_INCH, -a[13] / w * WW_INCH],
       ww_quat(g.call(r[0]), g.call(r[2]), g.call(r[1]).map { |x| -x }), [s[0], s[2], s[1]]]
    end

    # Quaternion [x, y, z, w] of the rotation whose columns are c0, c1, c2.
    def self.ww_quat(c0, c1, c2)
      m00 = c0[0]
      m10 = c0[1]
      m20 = c0[2]
      m01 = c1[0]
      m11 = c1[1]
      m21 = c1[2]
      m02 = c2[0]
      m12 = c2[1]
      m22 = c2[2]
      t = m00 + m11 + m22
      q = if t > 0
            s = Math.sqrt(t + 1.0) * 2
            [(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, s / 4]
          elsif m00 > m11 && m00 > m22
            s = Math.sqrt(1.0 + m00 - m11 - m22) * 2
            [s / 4, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s]
          elsif m11 > m22
            s = Math.sqrt(1.0 + m11 - m00 - m22) * 2
            [(m01 + m10) / s, s / 4, (m12 + m21) / s, (m02 - m20) / s]
          else
            s = Math.sqrt(1.0 + m22 - m00 - m11) * 2
            [(m02 + m20) / s, (m12 + m21) / s, s / 4, (m10 - m01) / s]
          end
      l = Math.sqrt(q.inject(0.0) { |sum, v| sum + v * v })
      q.map { |v| v / l }
    end

    # Writes scene.gltf and scene.bin from the collected batches. Returns the figures of the export.
    def self.ww_write(st, gltf)
      lightmap = st['lm'] ? ww_pack(st['lm']) : nil
      bin = []
      off = 0
      views = []
      accs = []
      lo = [Float::INFINITY] * 3
      hi = [-Float::INFINITY] * 3
      add = lambda do |data, fmt, type, comp, target, bounds|
        s = data.pack(fmt)
        v = { 'buffer' => 0, 'byteOffset' => off, 'byteLength' => s.bytesize }
        v['target'] = target if target
        views << v
        bin << s
        off += s.bytesize
        width = { 'SCALAR' => 1, 'VEC2' => 2, 'VEC3' => 3, 'VEC4' => 4 }[type]
        acc = { 'bufferView' => views.size - 1, 'componentType' => comp, 'count' => data.size / width, 'type' => type }
        if bounds
          mn = [Float::INFINITY] * 3
          mx = [-Float::INFINITY] * 3
          i = 0
          n = data.size
          while i < n
            3.times do |k|
              x = data[i + k]
              mn[k] = x if x < mn[k]
              mx[k] = x if x > mx[k]
            end
            i += 3
          end
          # the values as 32-bit floats, as they are stored (the bounds must hold what is in the buffer)
          acc['min'] = mn.pack('e3').unpack('e3')
          acc['max'] = mx.pack('e3').unpack('e3')
          3.times do |k|
            lo[k] = mn[k] if mn[k] < lo[k]
            hi[k] = mx[k] if mx[k] > hi[k]
          end
        end
        accs << acc
        accs.size - 1
      end
      tris = 0
      verts = 0
      prim = lambda do |key, b|
        next nil if b['idx'].empty?
        attrs = { 'POSITION' => add.call(b['pos'], 'e*', 'VEC3', 5126, 34_962, true),
                  'NORMAL' => add.call(b['nrm'], 'e*', 'VEC3', 5126, 34_962, false) }
        attrs['TEXCOORD_0'] = add.call(b['uv'], 'e*', 'VEC2', 5126, 34_962, false) if b['n'] > 0 && b['uv'].size == b['n'] * 2
        if lightmap && b['uv2'] && b['uv2'].size == b['n'] * 2
          attrs['TEXCOORD_1'] = add.call(b['uv2'], 'e*', 'VEC2', 5126, 34_962, false)
          attrs['TEXCOORD_0'] ||= attrs['TEXCOORD_1'] # importers stop at the first missing set; an untextured material ignores it
        end
        verts += b['n']
        { 'attributes' => attrs, 'indices' => add.call(b['idx'], 'V*', 'SCALAR', 5125, 34_963, false), 'material' => key[0], 'mode' => 4 }
      end
      meshes = []
      nodes = []
      st['world'].each do |key, b|
        pr = prim.call(key, b)
        next unless pr
        tris += b['idx'].size / 3
        meshes << { 'name' => "#{key[1]} #{st['mat_list'][key[0]]['name']}", 'primitives' => [pr] }
        nodes << { 'name' => meshes.last['name'], 'mesh' => meshes.size - 1, 'extras' => { 'cat' => key[1] } }
      end
      doors = 0
      st['door_list'].each do |leaf|
        own = 0
        prims = leaf['prims'].map do |key, b|
          pr = prim.call(key, b)
          own += b['idx'].size / 3 if pr
          pr
        end.compact
        next if prims.empty?
        tris += own
        doors += 1
        meshes << { 'name' => leaf['name'], 'primitives' => prims }
        extras = { 'cat' => 'door', 'leaf' => true }
        extras['obb'] = leaf['obb'] if leaf['obb']
        extras['guess'] = true if leaf['guess']
        nodes << { 'name' => leaf['name'], 'mesh' => meshes.size - 1, 'extras' => extras }
      end
      merged = nodes.size
      drawn = tris
      placed = 0
      st['defs'].each_value do |rec|
        own = 0
        prims = rec['prims'].map do |key, b|
          pr = prim.call(key, b)
          own += b['idx'].size / 3 if pr
          pr
        end.compact
        next if prims.empty?
        n = rec['trs'].size
        tris += own
        drawn += own * n
        placed += n
        meshes << { 'name' => rec['name'], 'primitives' => prims }
        inst = { 'TRANSLATION' => add.call(rec['trs'].map { |t| t[0] }.flatten, 'e*', 'VEC3', 5126, nil, false),
                 'ROTATION' => add.call(rec['trs'].map { |t| t[1] }.flatten, 'e*', 'VEC4', 5126, nil, false),
                 'SCALE' => add.call(rec['trs'].map { |t| t[2] }.flatten, 'e*', 'VEC3', 5126, nil, false) }
        nodes << { 'name' => rec['name'], 'mesh' => meshes.size - 1, 'extras' => { 'cat' => rec['cat'], 'count' => n },
                   'extensions' => { 'EXT_mesh_gpu_instancing' => { 'attributes' => inst } } }
      end
      raise ArgumentError, 'Nothing visible to export: the model has no visible face.' if nodes.empty?
      doc = { 'asset' => { 'version' => '2.0', 'generator' => "SketchUp MCP #{VERSION}" }, 'scene' => 0,
              'scenes' => [{ 'nodes' => (0...nodes.size).to_a }], 'nodes' => nodes, 'meshes' => meshes,
              'materials' => st['mat_list'], 'accessors' => accs, 'bufferViews' => views,
              'buffers' => [{ 'uri' => 'scene.bin', 'byteLength' => off }] }
      unless st['images'].empty?
        doc['images'] = st['images'].map { |im| { 'uri' => im['uri'] } }
        doc['textures'] = (0...st['images'].size).map { |i| { 'source' => i, 'sampler' => 0 } }
        doc['samplers'] = [{ 'magFilter' => 9729, 'minFilter' => 9987, 'wrapS' => 10_497, 'wrapT' => 10_497 }]
      end
      if nodes.size > merged
        doc['extensionsUsed'] = ['EXT_mesh_gpu_instancing']
        doc['extensionsRequired'] = ['EXT_mesh_gpu_instancing']
      end
      File.open(File.join(File.dirname(gltf), 'scene.bin'), 'wb') { |f| bin.each { |s| f.write(s) } }
      File.open(gltf, 'wb') { |f| f.write(JSON.generate(doc)) }
      { 'triangles_stored' => tris, 'triangles_drawn' => drawn, 'vertices' => verts, 'draw_calls' => meshes.inject(0) { |s, m| s + m['primitives'].size },
        'merged_batches' => merged - doors, 'doors' => doors, 'instanced_components' => nodes.size - merged, 'instanced_placements' => placed,
        'materials' => st['mat_list'].size, 'textures' => st['images'].size,
        'texture_bytes' => st['images'].inject(0) { |s, im| s + im['bytes'] },
        'largest_texture_px' => st['images'].map { |im| im['px'].max }.max,
        'lightmap' => lightmap, 'bin_bytes' => off, 'min_m' => lo.map { |v| v.round(3) }, 'max_m' => hi.map { |v| v.round(3) } }
    end

    def self.cmd_save_model(p)
      path = p['path'].to_s
      ok = path.empty? ? model.save : model.save(path)
      { 'ok' => ok ? true : false, 'path' => utf8(model.path) }
    end

    def self.cmd_open_model(p)
      path = p['path'].to_s
      raise ArgumentError, "File not found: #{path}" unless File.exist?(path)
      ok = Sketchup.open_file(path)
      { 'ok' => ok ? true : false, 'title' => utf8(model.title) }
    end

    def self.cmd_new_model(_p)
      Sketchup.file_new
      { 'ok' => true }
    end

    def self.cmd_undo(_p)
      Sketchup.send_action('editUndo:')
      { 'ok' => true }
    end

    # Run arbitrary Ruby inside SketchUp (like AutoCAD's run_lisp).
    # The whole code is 1 Undo step (undo_step=false: none, for code that opens its own, e.g. a renderer). deferred=true:
    # run it once this command has answered (a long render would time out), result kept for deferred_status.
    # Returns the last value + the puts output.
    def self.cmd_run_ruby(p)
      code = p['code'].to_s
      raise ArgumentError, 'Missing code' if code.strip.empty?
      unless ruby_on?
        raise ArgumentError, 'run_ruby is turned off in SketchUp (Extensions > SU MCP Bridge > Allow Ruby code (run_ruby)): ' \
                             'use the other tools, or ask the user to turn it on.'
      end
      return run_ruby_later(code) if p['deferred'] == true
      out = StringIO.new
      old = $stdout
      result = nil
      begin
        $stdout = out
        # inside a deferred run (its code let SketchUp take this command) no Undo step is opened: it would cut the run's own
        wrap = p['undo_step'] != false && !(@deferred && @deferred['state'] == 'running')
        result = wrap ? with_operation('run_ruby') { |_m| run_code(code) } : run_code(code, false)
      ensure
        $stdout = old
      end
      { 'result' => utf8(safe_inspect(result))[0, MAX_TEXT], 'stdout' => utf8(out.string)[0, MAX_TEXT] }
    end

    def self.run_code(code, undo_step = true)
      eval(code, TOPLEVEL_BINDING, 'mcp_run_ruby', 1) # rubocop:disable Security/Eval
    rescue NoMemoryError, SignalException, StandardError, ScriptError
      raise
    rescue SystemExit => e
      raise RuntimeError, "run_ruby must not call exit/abort (SystemExit)#{undo_step ? ' - changes were rolled back' : ''}", e.backtrace
    rescue Exception => e # rubocop:disable Lint/RescueException
      # e.g. SystemStackError (infinite recursion): convert to a regular error so Claude is told right away
      raise RuntimeError, "#{e.class}: #{e.message}", e.backtrace
    end

    def self.safe_inspect(v)
      v.inspect
    rescue StandardError
      v.to_s
    end

    # The last deferred run_ruby: {id, state (scheduled/running/done/error), result or error, stdout, times}.
    def self.deferred_status
      @deferred
    end

    def self.deferred_busy?
      @deferred && %w[scheduled running].include?(@deferred['state'])
    end

    def self.run_ruby_later(code)
      if deferred_busy?
        raise ArgumentError, "A deferred run_ruby (id #{@deferred['id']}) is still #{@deferred['state']}: wait until " \
                             'KhuongDoan::SuMcp.deferred_status shows it done or error.'
      end
      id = (@deferred_n = (@deferred_n || 0) + 1)
      st = @deferred = { 'id' => id, 'state' => 'scheduled', 'scheduled_at' => Time.now.to_s }
      UI.start_timer(0, false) do
        next unless st['state'] == 'scheduled' # the timer can fire twice in some versions
        st['state'] = 'running'
        out = StringIO.new
        old = $stdout
        begin
          $stdout = out
          r = run_code(code, false)
          st.merge!('state' => 'done', 'result' => utf8(safe_inspect(r))[0, MAX_TEXT])
        rescue Exception => e # rubocop:disable Lint/RescueException
          st.merge!('state' => 'error', 'error' => utf8("#{e.class}: #{e.message}")[0, MAX_TEXT])
        ensure
          $stdout = old
          st['stdout'] = utf8(out.string)[0, MAX_TEXT]
          st['finished_at'] = Time.now.to_s
        end
      end
      { 'deferred' => true, 'id' => id, 'state' => 'scheduled',
        'note' => 'The code runs in SketchUp right after this answer, outside any Undo step. SketchUp does not answer ' \
                  'other commands until it has finished. Check it with run_ruby code "KhuongDoan::SuMcp.deferred_status".' }
    end

    # ------------------------------------------------------------------
    # create_room: a finished room from its outline (the bare inner face of its walls). Every finish is its own tagged
    # group inside one untagged room group named after the room, so interior_takeoff measures it right away:
    #   floor finish  - top at the finished floor level (FFL), thickness below it;
    #   wall finishes - one thin panel per outline edge, built inward, openings cut through; each panel group is
    #                   placed in its edge's own axes (x along the edge, y into the room), so its box follows the wall;
    #   ceiling board - underside at FFL + height;
    #   skirting      - one run per edge inside the wall finish, interrupted at doors, stopping at the wall finish of
    #                   the next wall at convex corners;
    #   doors/windows - a leaf/pane in each opening that has a tag (DR door, WN window, GL glass: counted as items).
    # Lengths in mm. One Undo step.
    # ------------------------------------------------------------------
    ROOM_WORDS = {
      'en' => { 'floor' => 'floor', 'ceiling' => 'ceiling', 'wall' => 'wall', 'skirting' => 'skirting',
                'door' => 'door', 'window' => 'window', 'glass' => 'glass', 'opening' => 'opening', 'reveal' => 'reveals' },
      'vi' => { 'floor' => "sàn", 'ceiling' => "trần", 'wall' => "tường", 'skirting' => 'len',
                'door' => "cửa", 'window' => "cửa sổ", 'glass' => "vách kính", 'opening' => "ô mở", 'reveal' => "má cửa" }
    }.freeze

    def self.num(v, name)
      Float(v)
    rescue StandardError
      raise ArgumentError, "#{name} must be a number (mm), got: #{v.inspect}"
    end

    # "<code> <room> - <location>", e.g. "WL-01 Living room - wall 2"; without a tag: "<room> - <location>".
    def self.room_part_name(tag, room, location)
      code = tag ? (tag_code(tag)[1] || tag_code(tag)[0]) : nil
      [code, "#{room} - #{location}"].compact.join(' ')
    end

    def self.room_finish(g, cfg, name, styles)
      g.name = name
      tag = cfg['tag'].to_s.empty? ? nil : get_tag(cfg['tag'], styles[cfg['tag'].to_s])
      g.layer = tag || model.layers[0]
      mat = get_material(cfg['material'], cfg['color'])
      g.material = mat if mat
      g
    end

    # Group placed in the axes of an outline edge: x along the edge from point a, y into the room, z up from FFL.
    def self.room_edge_group(ents, a, b, ffl)
      dx = b[0] - a[0]
      dy = b[1] - a[1]
      len = Math.sqrt(dx * dx + dy * dy)
      u = Geom::Vector3d.new(dx / len, dy / len, 0)
      n = Geom::Vector3d.new(-dy / len, dx / len, 0) # counter-clockwise outline: the room is on the left
      g = ents.add_group
      g.transformation = Geom::Transformation.axes(Geom::Point3d.new(a[0].mm, a[1].mm, ffl), u, n, Z_AXIS)
      g
    end

    # A box in edge axes: s0..s1 along the edge, z0..z1 up, off..off + t into the room (mm); holes cut through it.
    # The face is made of the cells of a grid through the hole edges, leaving out the cells inside a hole, and merged
    # again by erasing the edges between cells (drawing a hole on a face is not reliable: SketchUp may not split the face
    # when the hole touches two of its sides, e.g. a floor-to-ceiling glass wall next to a door). Every piece left is
    # pushed into a box. Returns false when nothing is left (an opening covers the whole panel).
    def self.room_panel(ents, s0, s1, z0, z1, off, t, holes = [])
      pt = lambda { |x, z| Geom::Point3d.new(x.mm, off.mm, z.mm) }
      breaks = lambda do |lo, hi, vals|
        out = [lo.to_f]
        (vals.map { |v| [[v.to_f, lo.to_f].max, hi.to_f].min } + [hi.to_f]).sort.each do |v|
          out << v if v - out.last > 0.5 # cuts closer than 0.5 mm are one cut
        end
        out[-1] = hi.to_f
        out
      end
      xs = breaks.call(s0, s1, holes.flat_map { |h| [h[0], h[1]] })
      zs = breaks.call(z0, z1, holes.flat_map { |h| [h[2], h[3]] })
      xs.each_cons(2) do |x0, x1|
        zs.each_cons(2) do |c0, c1|
          cx = (x0 + x1) / 2.0
          cz = (c0 + c1) / 2.0
          next if holes.any? { |h0, h1, hz0, hz1| cx > h0 && cx < h1 && cz > hz0 && cz < hz1 }
          ents.add_face(pt.call(x0, c0), pt.call(x1, c0), pt.call(x1, c1), pt.call(x0, c1))
        end
      end
      ents.grep(Sketchup::Edge).each { |e| e.erase! if e.valid? && e.faces.size == 2 } # merge the cells
      # closing a ring of cells round a hole leaves its last edge with the same face on both sides: drop such leftovers
      ents.grep(Sketchup::Edge).each { |e| e.erase! if e.valid? && e.faces.size < 2 && !face_border?(e) }
      faces = ents.grep(Sketchup::Face).to_a
      return false if faces.empty?
      faces.each do |face|
        next unless face.valid?
        face.reverse! if face.normal.y < 0
        face.pushpull(t.mm)
      end
      true
    end

    # Is the edge on the outline of one of its faces (a real border), not a seam inside it?
    def self.face_border?(e)
      e.faces.any? { |f| f.loops.any? { |l| l.edges.include?(e) } }
    end

    def self.seg_cross?(p1, p2, q1, q2)
      d = lambda { |a, b, c| (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) }
      d1 = d.call(q1, q2, p1)
      d2 = d.call(q1, q2, p2)
      d3 = d.call(p1, p2, q1)
      d4 = d.call(p1, p2, q2)
      ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
    end

    def self.cmd_create_room(p)
      name = p['name'].to_s.strip
      raise ArgumentError, 'name (the room name) is required' if name.empty?
      level = num(p['level'] || 0, 'level')
      height = num(p['height'] || 2700, 'height')
      raise ArgumentError, 'height must be > 0 (mm)' unless height > 0
      pts = Array(p['points']).map do |q|
        raise ArgumentError, "Every outline point must be [x, y] (mm), got: #{q.inspect}" unless q.is_a?(Array) && q.size >= 2
        [num(q[0], 'x'), num(q[1], 'y')]
      end
      pts.pop if pts.size > 3 && (pts.last[0] - pts.first[0]).abs < 0.5 && (pts.last[1] - pts.first[1]).abs < 0.5
      raise ArgumentError, 'The outline needs at least 3 points' if pts.size < 3
      pts.each_with_index do |q, i|
        r = pts[(i + 1) % pts.size]
        next unless (r[0] - q[0]).abs < 0.5 && (r[1] - q[1]).abs < 0.5
        raise ArgumentError, "Points #{i + 1} and #{(i + 1) % pts.size + 1} are the same: remove one (edges are numbered from the points)"
      end
      n = pts.size
      n.times do |i|
        (i + 2...n).each do |j|
          next if i.zero? && j == n - 1
          if seg_cross?(pts[i], pts[(i + 1) % n], pts[j], pts[(j + 1) % n])
            raise ArgumentError, "The outline crosses itself (edge #{i + 1} and edge #{j + 1}): list the points in order around the room"
          end
        end
      end
      area2 = 0.0
      pts.each_with_index { |q, i| r = pts[(i + 1) % n]; area2 += q[0] * r[1] - r[0] * q[1] }
      raise ArgumentError, 'The outline has no area (points in a line?)' if area2.abs < 1.0
      reversed = area2 < 0
      pts.reverse! if reversed # counter-clockwise from here on
      lens = (0...n).map { |i| a = pts[i]; b = pts[(i + 1) % n]; Math.sqrt((b[0] - a[0])**2 + (b[1] - a[1])**2) }
      given = lambda { |i| (reversed ? (n - 2 - i) % n : i) + 1 } # edge number as the user gave it
      words = ROOM_WORDS[p['language'] == 'vi' ? 'vi' : 'en'].merge(p['labels'].is_a?(Hash) ? p['labels'].reject { |_, v| v.to_s.empty? } : {})
      styles = p['tag_styles'].is_a?(Hash) ? p['tag_styles'] : {}
      floor = p['floor'].is_a?(Hash) ? p['floor'] : nil
      walls = p['walls'].is_a?(Hash) ? p['walls'] : nil
      ceiling = p['ceiling'].is_a?(Hash) ? p['ceiling'] : nil
      skirting = p['skirting'].is_a?(Hash) ? p['skirting'] : nil
      wall_h = walls && walls['height'] ? num(walls['height'], 'walls.height') : height
      wall_t = walls ? num(walls['thickness'] || 10, 'walls.thickness') : 0.0
      by_edge = walls && walls['by_edge'].is_a?(Hash) ? walls['by_edge'] : {}
      edge_of = lambda do |k|
        i = Integer(k) - 1
        raise ArgumentError, "Edge #{k} does not exist (the outline has #{n} edges, numbered from 1)" unless i >= 0 && i < n
        reversed ? (n - 2 - i) % n : i
      end
      edge_cfg = {}
      by_edge.each { |k, v| edge_cfg[edge_of.call(k)] = v.is_a?(Hash) ? v : {} }
      opens = Array(p['openings']).map do |o|
        raise ArgumentError, 'Every opening must be an object' unless o.is_a?(Hash)
        e = edge_of.call(o['edge'])
        w = num(o['width'], 'opening width')
        h = num(o['height'], 'opening height')
        sill = num(o['sill'] || 0, 'opening sill')
        off = num(o['offset'] || 0, 'opening offset')
        off = lens[e] - off - w if reversed # offsets are measured from the start of the edge as given
        raise ArgumentError, "Opening on edge #{o['edge']}: width and height must be > 0" unless w > 0 && h > 0
        unless off >= -0.5 && off + w <= lens[e] + 0.5
          raise ArgumentError, "Opening on edge #{o['edge']} does not fit: the edge is #{lens[e].round} mm long"
        end
        raise ArgumentError, "Opening on edge #{o['edge']} is higher than the room (#{height.round} mm)" if sill + h > height + 0.5
        # what fills it: the type given, else the tag code (DR door, WN window, GL glass), else a door below 50 mm
        code = tag_code(o['tag'].to_s)[0]
        kind = o['type'].to_s
        unless kind.empty? || %w[door window glass opening].include?(kind)
          raise ArgumentError, "Opening on edge #{o['edge']}: type must be door, window, glass or opening"
        end
        if kind.empty?
          kind = { 'DR' => 'door', 'WN' => 'window', 'GL' => 'glass' }[code] || (sill < 50.0 ? 'door' : 'window')
        end
        { 'edge' => e, 'from' => [off, 0.0].max, 'to' => [off + w, lens[e]].min, 'sill' => [sill, 0.0].max,
          'top' => [sill + h, height].min, 'kind' => kind, 'tag' => o['tag'].to_s, 'material' => o['material'],
          'color' => o['color'], 'name' => o['name'], 'given' => o['edge'],
          'reveal' => o['reveal'] ? [num(o['reveal'], 'opening reveal'), 0.0].max : 0.0 }
      end
      opens.group_by { |o| o['edge'] }.each_value do |list|
        list.combination(2).each do |x, y|
          next unless y['from'] < x['to'] - 0.5 && x['from'] < y['to'] - 0.5 && y['sill'] < x['top'] && x['sill'] < y['top']
          raise ArgumentError, "Two openings overlap on edge #{x['given']}"
        end
      end
      # At the corner at the END of edge i (point i+1), the finish faces of the two walls meet this far from the corner
      # along the edges: inside the edge at a convex corner (+, wall_t at a right angle), beyond it at a reflex one (-).
      corner = (0...n).map do |i|
        a = pts[i]
        b = pts[(i + 1) % n]
        c = pts[(i + 2) % n]
        ux = b[0] - a[0]
        uy = b[1] - a[1]
        vx = c[0] - b[0]
        vy = c[1] - b[1]
        e = wall_t * Math.tan(Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy) / 2.0)
        lim = [lens[i], lens[(i + 1) % n]].min / 2.0 # very sharp corners
        e > lim ? lim : (e < -lim ? -lim : e)
      end
      ffl = level.mm
      parts = []
      q = { 'floor_area_m2' => (area2.abs / 2.0 / 1e6).round(3), 'perimeter_m' => (lens.inject(:+) / 1000.0).round(3) }
      with_operation('create_room') do |m|
        old_layer = m.active_layer
        m.active_layer = m.layers[0] # raw faces and edges stay Untagged, whatever tag is active
        begin
          room = m.active_entities.add_group
          room.name = name
          room.layer = m.layers[0]
          ents = room.entities
          add = lambda { |g, kind| parts << { 'id' => g.entityID, 'kind' => kind, 'name' => utf8(g.name), 'tag' => tag_name(g.layer) } }
          if floor
            g = ents.add_group
            f = g.entities.add_face(pts.map { |x, y| Geom::Point3d.new(x.mm, y.mm, ffl) })
            f.reverse! if f.normal.z < 0
            f.pushpull(-num(floor['thickness'] || 12, 'floor.thickness').mm)
            add.call(room_finish(g, floor, room_part_name(floor['tag'], name, words['floor']), styles), 'floor')
          end
          if ceiling
            g = ents.add_group
            f = g.entities.add_face(pts.map { |x, y| Geom::Point3d.new(x.mm, y.mm, ffl + height.mm) })
            f.reverse! if f.normal.z < 0
            f.pushpull(num(ceiling['thickness'] || 9, 'ceiling.thickness').mm)
            add.call(room_finish(g, ceiling, room_part_name(ceiling['tag'], name, words['ceiling']), styles), 'ceiling')
            q['ceiling_area_m2'] = q['floor_area_m2']
          end
          skip = lambda { |i| edge_cfg[i] && edge_cfg[i]['none'] }
          if walls
            gross = net = rev = 0.0
            n.times do |i|
              next if skip.call(i)
              cfg = walls.merge((edge_cfg[i] || {}).reject { |k, v| k == 'none' || v.nil? || v.to_s.empty? })
              # holes clipped to the wall height (a wainscot lower than a door top is simply cut)
              holes = opens.select { |o| o['edge'] == i && o['sill'] < wall_h - 0.5 }.map { |o| [o['from'], o['to'], o['sill'], [o['top'], wall_h].min] }
              g = room_edge_group(ents, pts[i], pts[(i + 1) % n], ffl)
              # at a reflex corner the panel runs on to the next wall's finish face (no notch between the two finishes)
              ext = corner[i] < 0 && !skip.call((i + 1) % n) ? -corner[i] : 0.0
              if room_panel(g.entities, 0.0, lens[i] + ext, 0.0, wall_h, 0.0, wall_t, holes)
                add.call(room_finish(g, cfg, room_part_name(cfg['tag'], name, "#{words['wall']} #{given.call(i)}"), styles), 'wall')
              else
                g.erase!
              end
              gross += (lens[i] + ext) * wall_h
              net += (lens[i] + ext) * wall_h - holes.inject(0.0) { |s, h| s + (h[1] - h[0]) * (h[3] - h[2]) }
              # reveals: the wall finish turned into the openings that have a reveal depth (jambs, head, and the sill of
              # an opening above the floor), each lining its own thin board behind the outline
              lined = opens.select { |o| o['edge'] == i && o['reveal'] > 0.5 && o['sill'] < wall_h - 0.5 && wall_t > 0.5 }
              next if lined.empty?
              rg = room_edge_group(ents, pts[i], pts[(i + 1) % n], ffl)
              lined.each do |o|
                top = [o['top'], wall_h].min
                # an opening up to the ceiling, or higher than the wall finish (a wainscot), has no head
                head = o['top'] < height - 0.5 && o['top'] <= wall_h + 0.5
                boards = [[o['from'], o['from'] + wall_t, o['sill'], top], [o['to'] - wall_t, o['to'], o['sill'], top]]
                boards << [o['from'] + wall_t, o['to'] - wall_t, top - wall_t, top] if head
                boards << [o['from'] + wall_t, o['to'] - wall_t, o['sill'], o['sill'] + wall_t] if o['kind'] != 'door' && o['sill'] > 0.5
                boards.each do |x0, x1, z0, z1|
                  next unless x1 - x0 > 0.5 && z1 - z0 > 0.5
                  lining = rg.entities.add_group
                  lining.set_attribute('su_mcp', 'part', 'reveal') # measured with the reveals, not as a wall
                  room_panel(lining.entities, x0, x1, z0, z1, -o['reveal'], o['reveal'])
                  rev += o['reveal'] * [x1 - x0, z1 - z0].max # one face of the lining
                end
              end
              add.call(room_finish(rg, cfg, room_part_name(cfg['tag'], name, "#{words['reveal']} #{given.call(i)}"), styles), 'reveal')
            end
            q['wall_area_gross_m2'] = (gross / 1e6).round(3)
            q['wall_area_net_m2'] = (net / 1e6).round(3)
            q['reveal_area_m2'] = (rev / 1e6).round(3) if rev > 0
          end
          if skirting
            sh = num(skirting['height'] || 80, 'skirting.height')
            st = num(skirting['thickness'] || 12, 'skirting.thickness')
            total = 0.0
            n.times do |i|
              next if skip.call(i)
              # on the wall finish face, from one neighbouring finish face to the other (shorter than the edge at
              # convex corners, longer at reflex ones)
              start = skip.call((i - 1) % n) ? 0.0 : corner[(i - 1) % n]
              stop = skip.call((i + 1) % n) ? lens[i] : lens[i] - corner[i]
              cuts = opens.select { |o| o['edge'] == i && o['sill'] < sh }.map { |o| [o['from'], o['to']] }.sort # doors, floor windows
              segs = []
              s = start
              cuts.each do |c0, c1|
                segs << [s, [c0, stop].min] if [c0, stop].min - s > 1.0
                s = [s, c1].max
              end
              segs << [s, stop] if stop - s > 1.0
              next if segs.empty?
              g = room_edge_group(ents, pts[i], pts[(i + 1) % n], ffl)
              segs.each do |s0, s1|
                sub = g.entities.add_group
                room_panel(sub.entities, s0, s1, 0.0, sh, wall_t, st)
                sub.explode
                total += s1 - s0
              end
              add.call(room_finish(g, skirting, room_part_name(skirting['tag'], name, "#{words['skirting']} #{given.call(i)}"), styles), 'skirting')
            end
            q['skirting_m'] = (total / 1000.0).round(3)
          end
          opens.each_with_index do |o, k|
            next if o['tag'].empty? || o['kind'] == 'opening' # a hole only
            i = o['edge']
            g = room_edge_group(ents, pts[i], pts[(i + 1) % n], ffl)
            th = o['kind'] == 'door' ? 40.0 : 10.0 # door leaf / glass pane, centred in the wall finish
            lt = o['reveal'] > 0.5 && walls && !skip.call(i) ? wall_t : 0.0 # between the reveal linings
            room_panel(g.entities, o['from'] + lt, o['to'] - lt, o['sill'] + (o['kind'] != 'door' && o['sill'] > 0.5 ? lt : 0.0),
                       o['top'] - (o['top'] < height - 0.5 ? lt : 0.0), wall_t / 2.0 - th / 2.0, th)
            label = o['name'].to_s.empty? ? "#{words[o['kind']]} #{k + 1}" : o['name'].to_s
            cfg = o
            if o['kind'] != 'door' && o['material'].to_s.empty? && o['color'].to_s.empty?
              # a pane without a material gets a see-through glass one
              glass = FW_NAMES[p['language'] == 'vi' ? 'vi' : 'en']['glass']
              fresh = named(m.materials, glass).nil?
              get_material(glass, FW_COLORS['glass']).alpha = 0.35 if fresh
              cfg = o.merge('material' => glass)
            end
            add.call(room_finish(g, cfg, room_part_name(o['tag'], name, label), styles), o['kind'])
          end
          # what was built, kept on the room: interior_takeoff compares it with what it measures
          room.set_attribute('su_mcp', 'room_q', JSON.generate(floor ? q : q.reject { |k, _| k == 'floor_area_m2' }))
          { 'room' => entity_summary(room), 'parts' => parts, 'quantities' => q,
            'note' => 'Edges are numbered from 1 (edge 1 goes from point 1 to point 2). The floor finish lies below the ' \
                      'finished floor level, the ceiling board above FFL + height; walls and skirting are inside the outline. ' \
                      'Wall, skirting, door and window groups have their own axes (origin at the start of their edge, x along ' \
                      'it, y into the room): to add geometry given in model coordinates inside one, transform the points by ' \
                      'the inverse of its transformation and of the room group\'s.' }
        ensure
          m.active_layer = old_layer if old_layer && old_layer.valid?
        end
      end
    end

    # ------------------------------------------------------------------
    # check_model: model health check (read only, unless purge). Every entity collection is checked once.
    # ------------------------------------------------------------------
    UNIT_NAMES = %w[inch feet mm cm m yard].freeze

    def self.ck_holder(e)
      return { 'id' => nil, 'name' => '(top level)' } if e.nil?
      nm = utf8(e.name).strip
      nm = utf8(e.definition.name) if nm.empty? && e.is_a?(Sketchup::ComponentInstance)
      { 'id' => e.entityID, 'name' => nm.empty? ? '[Group]' : nm }
    end

    def self.ck_add(st, key, item, cap = 20)
      list = st[key] ||= []
      list << item if list.size < cap
    end

    # Checks of one entity collection (a definition's or the model's), done once whatever its instance count.
    def self.ck_collection(ents, owner, st)
      faces = edges = stray = tiny = raw_tagged = mixed = 0
      seen = {}
      ents.each do |e|
        st['used_layers'][e.layer] = true if e.respond_to?(:layer)
        st['hidden'] += 1 if e.respond_to?(:hidden?) && e.hidden? && (e.is_a?(Sketchup::Group) || e.is_a?(Sketchup::ComponentInstance))
        case e
        when Sketchup::Face
          faces += 1
          raw_tagged += 1 unless untagged?(e.layer)
          st['used_mats'][e.material] = true if e.material
          st['used_mats'][e.back_material] = true if e.back_material
        when Sketchup::Edge
          edges += 1
          raw_tagged += 1 unless untagged?(e.layer)
          stray += 1 if e.faces.empty?
          st['used_mats'][e.material] = true if e.material
          fs = e.faces
          mixed += 1 if fs.size == 2 && e.reversed_in?(fs[0]) == e.reversed_in?(fs[1])
          tiny += 1 if e.length < 1.mm
        when Sketchup::Group, Sketchup::ComponentInstance
          st['used_mats'][e.material] = true if e.material
          next if e.hidden? # hidden alternatives of a dynamic component are not duplicates
          a = e.transformation.to_a.map { |v| v.round(4) }
          k = [e.definition, a, e.layer]
          if seen[k]
            ck_add(st, 'dups', { 'id' => e.entityID, 'same_as' => seen[k], 'name' => ck_holder(e)['name'], 'in' => ck_holder(owner)['name'] })
            st['dups_n'] += 1
          else
            seen[k] = e.entityID
          end
        end
      end
      st['faces'] += faces
      st['edges'] += edges
      st['stray'] += stray
      st['tiny'] += tiny
      if stray > 0
        ck_add(st, 'stray_in', ck_holder(owner).merge('edges' => stray))
      end
      if mixed > 0
        st['mixed'] += mixed
        ck_add(st, 'mixed_in', ck_holder(owner).merge('edges' => mixed))
      end
      if raw_tagged > 0
        st['raw_tagged'] += raw_tagged
        ck_add(st, 'raw_tagged_in', ck_holder(owner).merge('count' => raw_tagged))
      end
      faces
    end

    # Signed volume (in3) of a closed definition from its faces: negative when its faces point inwards.
    def self.ck_signed_volume(defn)
      v = 0.0
      defn.entities.grep(Sketchup::Face).each do |f|
        p0 = f.vertices.first.position
        n = f.normal
        v += (p0.x * n.x + p0.y * n.y + p0.z * n.z) * f.area / 3.0
      end
      v
    end

    def self.ck_walk(ents, owner, depth, inside_tagged, st)
      st['depth'] = depth if depth > st['depth']
      dk = owner ? owner.definition : :model
      k = [dk, inside_tagged]
      return if st['visited'][k]
      st['visited'][k] = true
      first = !st['collections'][dk]
      st['collections'][dk] = true
      faces = first ? ck_collection(ents, owner, st) : ents.count { |x| x.is_a?(Sketchup::Face) }
      if faces > 0 && !inside_tagged
        if owner.nil?
          st['raw_top'] = faces
        else
          ck_add(st, 'untagged_in', ck_holder(owner).merge('faces' => faces))
          st['untagged_n'] += 1
        end
      end
      ents.each do |e|
        next unless e.is_a?(Sketchup::Group) || e.is_a?(Sketchup::ComponentInstance)
        d = e.definition
        unless st['solid_checked'].key?(d)
          st['solid_checked'][d] = true
          if e.respond_to?(:manifold?) && e.manifold? && ck_signed_volume(d) < 0
            ck_add(st, 'inside_out', ck_holder(e).merge('definition' => utf8(d.name)))
            st['inside_out_n'] += 1
          end
        end
        ck_walk(d.entities, e, depth + 1, inside_tagged || !untagged?(e.layer), st)
      end
    end

    def self.cmd_check_model(p)
      m = model
      return ck_purge(p) if p['purge_only']
      st = { 'visited' => {}, 'collections' => {}, 'solid_checked' => {}, 'used_layers' => {}, 'used_mats' => {},
             'faces' => 0, 'edges' => 0, 'stray' => 0, 'tiny' => 0, 'raw_tagged' => 0, 'raw_top' => 0, 'hidden' => 0,
             'depth' => 0, 'dups_n' => 0, 'untagged_n' => 0, 'inside_out_n' => 0, 'mixed' => 0 }
      ck_walk(m.entities, nil, 0, false, st)
      st['used_layers'][m.layers[0]] = true
      defs = m.definitions.reject(&:image?)
      used_n = {}
      defs.each { |d| used_n[d] = d.count_used_instances }
      unused_defs = defs.select { |d| used_n[d].zero? }
      # materials owned by images or tags are not the user's materials
      managed = lambda { |x| !x.respond_to?(:owner_type) || !defined?(Sketchup::Material::OWNER_MANAGER) || x.owner_type == Sketchup::Material::OWNER_MANAGER }
      unused_mats = m.materials.select { |x| managed.call(x) && !st['used_mats'][x] }
      unused_tags = m.layers.reject { |l| st['used_layers'][l] }
      keep = Array(p['keep_codes']).map { |c| c.to_s.upcase }
      cctx = { 'codes' => {} }
      std_unused = unused_tags.count { |l| keep.include?(mt_code(utf8(l.name), cctx)) } # empty standard tags purge keeps
      heavy_tex = m.materials.map do |x|
        t = x.texture
        next nil unless t && t.image_width * t.image_height > 2048 * 2048
        { 'name' => utf8(x.display_name), 'px' => [t.image_width, t.image_height] }
      end.compact
      heavy_defs = defs.map do |d|
        f = d.entities.count { |x| x.is_a?(Sketchup::Face) }
        { 'name' => utf8(d.name), 'faces' => f, 'instances' => used_n[d], 'total' => f * used_n[d] }
      end.sort_by { |h| -h['total'] }.first(5).select { |h| h['total'] > 0 }
      unit = (m.options['UnitsOptions']['LengthUnit'] rescue nil)
      hidden_tags = m.layers.reject { |l| l.visible? || l.get_attribute('su_mcp', 'section_tag') }.map { |l| tag_name(l) }
      path = m.path.to_s
      {
        'summary' => {
          'title' => utf8(m.title), 'path' => utf8(path), 'saved' => !path.empty?,
          'file_mb' => !path.empty? && File.exist?(path) ? (File.size(path) / 1048576.0).round(2) : nil,
          'length_unit' => unit ? UNIT_NAMES[unit] : nil, 'faces_in_definitions' => st['faces'], 'edges' => st['edges'],
          'definitions' => defs.size, 'materials' => m.materials.size, 'tags' => m.layers.size,
          'scenes' => m.pages.size, 'max_nesting' => st['depth']
        },
        'raw_top_faces' => st['raw_top'],
        'untagged_geometry' => { 'count' => st['untagged_n'], 'in' => st['untagged_in'] || [] },
        'raw_tagged' => { 'count' => st['raw_tagged'], 'in' => st['raw_tagged_in'] || [] },
        'inside_out' => { 'count' => st['inside_out_n'], 'items' => st['inside_out'] || [] },
        'mixed_orientation' => { 'count' => st['mixed'], 'in' => st['mixed_in'] || [] },
        'duplicates' => { 'count' => st['dups_n'], 'items' => st['dups'] || [] },
        'stray_edges' => { 'count' => st['stray'], 'in' => st['stray_in'] || [] },
        'tiny_edges' => st['tiny'],
        'unused' => { 'definitions' => unused_defs.map { |d| utf8(d.name) }.first(30), 'definitions_n' => unused_defs.size,
                      'materials' => unused_mats.map { |x| utf8(x.display_name) }.first(30), 'materials_n' => unused_mats.size,
                      'tags' => unused_tags.map { |l| tag_name(l) }.first(30), 'tags_n' => unused_tags.size,
                      'tags_standard_n' => std_unused },
        'heavy_textures' => heavy_tex, 'heavy_definitions' => heavy_defs,
        'hidden' => { 'objects' => st['hidden'], 'tags' => hidden_tags },
        'tags_in_use' => m.layers.select { |l| st['used_layers'][l] && !untagged?(l) }.map { |l| utf8(l.name) }
      }
    end

    # Purge unused components and materials, and unused tags - but keep empty tags of the given codes (the tag
    # standard set up with setup_tags, still waiting for objects). One Undo step.
    def self.ck_purge(p)
      m = model
      keep = Array(p['keep_codes']).map { |c| c.to_s.upcase }
      st = { 'visited' => {}, 'collections' => {}, 'solid_checked' => {}, 'used_layers' => {}, 'used_mats' => {},
             'faces' => 0, 'edges' => 0, 'stray' => 0, 'tiny' => 0, 'raw_tagged' => 0, 'raw_top' => 0, 'hidden' => 0,
             'depth' => 0, 'dups_n' => 0, 'untagged_n' => 0, 'inside_out_n' => 0, 'mixed' => 0 }
      ck_walk(m.entities, nil, 0, false, st)
      ctx = { 'codes' => {} }
      before = [m.definitions.size, m.materials.size]
      kept = []
      unremovable = []
      removed_tags = 0
      with_operation('purge unused') do |mm|
        mm.definitions.purge_unused
        mm.materials.purge_unused
        mm.layers.to_a.each do |l|
          next if l == mm.layers[0] || st['used_layers'][l]
          code = mt_code(utf8(l.name), ctx)
          if code && keep.include?(code)
            kept << utf8(l.name)
            next
          end
          unless mm.layers.respond_to?(:remove) # SketchUp before 2020
            unremovable << utf8(l.name)
            next
          end
          mm.layers.remove(l)
          removed_tags += 1
        end
      end
      { 'purged' => { 'definitions' => before[0] - m.definitions.size, 'materials' => before[1] - m.materials.size,
                      'tags' => removed_tags }, 'kept_empty_standard_tags' => kept }.merge(
                        unremovable.empty? ? {} : { 'unused_tags_not_removed' => unremovable,
                                                    'note' => 'This SketchUp version cannot remove tags from a script: delete them in the Tags panel.' })
    end

    # ------------------------------------------------------------------
    # Rooms of the model (same rules as measure_tags): named untagged groups, levels holding rooms.
    # ------------------------------------------------------------------
    def self.rm_bounds(e, tr)
      bb = Geom::BoundingBox.new
      db = e.definition.bounds
      8.times { |i| bb.add(db.corner(i).transform(tr)) } unless db.empty?
      bb
    end

    def self.rm_find(ents, tr, path, level, ctx, out, levels)
      ents.each do |e|
        next unless mt_container?(e) && mt_visible?(e, ctx)
        own = untagged?(e.layer) ? nil : utf8(e.layer.name)
        next if own && mt_code(own, ctx) # a BOQ item, not a room
        d = e.definition
        next unless mt_holds_code?(d, ctx)
        wt = tr * e.transformation
        nm = utf8(e.name).strip
        if nm.empty?
          rm_find(d.entities, wt, path, level, ctx, out, levels)
        elsif mt_pure?(d, ctx)
          lv = path.empty? ? nm : "#{path} / #{nm}"
          levels << { 'name' => lv, 'entity' => e, 'bounds' => rm_bounds(e, wt) }
          rm_find(d.entities, wt, lv, lv, ctx, out, levels)
        else
          out << { 'name' => path.empty? ? nm : "#{path} / #{nm}", 'entity' => e, 'level' => level, 'bounds' => rm_bounds(e, wt) }
        end
      end
    end

    def self.rooms_of_model(ctx)
      out = []
      levels = []
      rm_find(model.entities, IDENTITY, '', nil, ctx, out, levels)
      [out, levels]
    end

    def self.light_ctx
      { 'hidden' => false, 'codes' => {}, 'shown' => {}, 'holds' => {}, 'pure' => {}, 'wrap' => {}, 'skipped' => {},
        'exclude' => [] }
    end

    # ------------------------------------------------------------------
    # create_scenes: documentation scenes from the tag standard and the rooms. Re-running replaces the scenes and
    # section planes it made before (attribute su_mcp/generated) for the same kinds and rooms. The user's view,
    # selected scene, style and display settings, shadows, axes, hidden objects, tag (and tag folder) visibility and
    # active section plane are restored afterwards. One Undo step.
    # ------------------------------------------------------------------
    SCENE_WORDS = {
      'en' => { 'plan' => 'Furniture plan', 'ceiling' => 'Reflected ceiling plan', 'floor' => 'Floor finish plan',
                'elev' => 'Elevation', 'persp' => 'View', 'look' => 'looking', 'sections' => 'Section planes' },
      'vi' => { 'plan' => "Mặt bằng bố trí", 'ceiling' => "Mặt bằng trần",
                'floor' => "Mặt bằng lát sàn", 'elev' => "Mặt đứng",
                'persp' => "Phối cảnh", 'look' => "nhìn về", 'sections' => "Mặt cắt" }
    }.freeze
    # A looks towards +Y, B +X, C -Y, D -X (the side of the room that is shown).
    ELEV_SIDES = [['A', [0, 1, 0], '+Y'], ['B', [1, 0, 0], '+X'], ['C', [0, -1, 0], '-Y'], ['D', [-1, 0, 0], '-X']].freeze
    VI_LETTERS = /[ơưạ-ỹ]/
    VI_WORDS = %r{(?:\A|[\s,.\-/])(?:phòng|khách|nhà|đá|đèn)(?=\z|[\s,.\-/])}

    def self.sc_mark(ent)
      ent.set_attribute('su_mcp', 'generated', true)
      ent
    end

    def self.cam_snapshot(c)
      snap = Sketchup::Camera.new(c.eye, c.target, c.up)
      snap.perspective = c.perspective?
      c.perspective? ? snap.fov = c.fov : snap.height = c.height
      snap.aspect_ratio = c.aspect_ratio if c.respond_to?(:aspect_ratio) && snap.respond_to?(:aspect_ratio=)
      snap
    end

    def self.tag_folders(l)
      out = []
      f = l.respond_to?(:folder) ? l.folder : nil
      while f
        out << f
        f = f.respond_to?(:folder) ? f.folder : nil
      end
      out
    end

    # Tag visibility for one scene: show = only these codes (tags with another code hidden), hide = these codes (all
    # other coded tags shown, whatever the current view: it may be a generated scene). Tags without a code keep the
    # visibility they had (they may hold a whole level). A shown tag's folders are shown.
    def self.sc_tags(vis, fvis, ctx, show, hide)
      want_f = {}
      vis.each do |l, was|
        next if l == model.layers[0]
        code = mt_code(utf8(l.name), ctx)
        v = if code.nil?
              was
            elsif show
              show.include?(code)
            else
              !hide.include?(code)
            end
        l.visible = v unless l.visible? == v
        tag_folders(l).each { |f| want_f[f] = true } if v && show && code
      end
      fvis.each do |f, was|
        v = want_f[f] ? true : was
        f.visible = v if f.respond_to?(:visible=) && f.visible? != v
      end
    end

    # Camera looking along dir at the world box bb (parallel: the box fills the view; perspective: from eye).
    def self.sc_frame(bb, dir, up)
      view = model.active_view
      ctr = bb.center
      d = Geom::Vector3d.new(dir[0], dir[1], dir[2]).normalize
      u = up.normalize
      r = d.cross(u).normalize
      ext_u = ext_r = 0.0
      8.times do |i|
        v = bb.corner(i) - ctr
        ext_u = [ext_u, dot(v, u).abs].max
        ext_r = [ext_r, dot(v, r).abs].max
      end
      aspect = view.vpheight > 0 ? view.vpwidth.to_f / view.vpheight : 1.5
      eye = ctr.offset(d.reverse, [bb.diagonal, 1000.mm].max * 2)
      cam = Sketchup::Camera.new(eye, ctr, u)
      cam.perspective = false
      cam.height = [2 * ext_u, 2 * ext_r / aspect, 100.mm].max * 1.08
      view.camera = cam
    end

    def self.sc_section(pt, normal, name, tag, kind, room)
      sp = model.entities.add_section_plane([pt, normal])
      sc_mark(sp)
      sc_scope(sp, kind, room)
      sp.name = name if sp.respond_to?(:name=)
      sp.layer = tag if tag
      model.entities.active_section_plane = sp
      sp
    end

    # Tag of the generated section planes, made hidden: an active section plane on a hidden tag still cuts, and
    # the planes do not clutter any view. The user's own scenes get it hidden too (new tags show in old scenes).
    def self.sc_section_tag(name)
      m = model
      t = m.layers.find { |l| l.get_attribute('su_mcp', 'section_tag') }
      return t if t
      nm = nfc(name)
      k = 1
      nm = "#{nfc(name)} (#{k += 1})" while named(m.layers, nm) # never take over a tag of the user's
      t = m.layers.add(nm)
      t.visible = false
      m.pages.each { |pg| pg.set_visibility(t, false) if pg.respond_to?(:set_visibility) }
      t.set_attribute('su_mcp', 'section_tag', true)
      t
    end

    # All tag folders, nested ones too (Layers#folders only lists the top ones). SketchUp 2021+.
    def self.sc_all_folders(holder, out = [])
      return out unless holder.respond_to?(:folders)
      holder.folders.each do |f|
        out << f
        sc_all_folders(f, out)
      end
      out
    end

    # Levels a generated plan hid (the user may be on such a scene) are shown while scenes are made; re-hidden after.
    def self.sc_unhide_levels(ents, out)
      ents.each do |e|
        next unless mt_container?(e) && untagged?(e.layer)
        lvl = e.get_attribute('su_mcp', 'level')
        if lvl && e.hidden?
          e.hidden = false
          out << e
        end
        sc_unhide_levels(e.definition.entities, out) if lvl || utf8(e.name).strip.empty?
      end
    end

    # The style the generated scenes use: the selected one, unless it is the ceiling plan's X-ray style (the user is on
    # that scene), then the style that one was made from.
    def self.sc_base_style(st)
      return st unless st && st.get_attribute('su_mcp', 'generated_style')
      own = model.styles.to_a.reject { |x| x.get_attribute('su_mcp', 'generated_style') }
      own.find { |x| x.name == st.get_attribute('su_mcp', 'base_style') } || own.first || st
    end

    # Hidden objects and geometry (top level and every definition) by id: selecting the user's scene again at the end
    # re-applies what it saved, so the state from before the run is put back from this.
    def self.sc_hidden_set
      out = {}
      add = lambda { |ents| ents.each { |e| out[e.entityID] = e if e.respond_to?(:hidden?) && e.hidden? } }
      add.call(model.entities)
      model.definitions.each { |d| add.call(d.entities) unless d.image? }
      out
    end

    def self.sc_shadow_snapshot
      out = {}
      model.shadow_info.each { |k, v| out[k] = v }
      out
    end

    def self.sc_shadow_restore(snap)
      si = model.shadow_info
      snap.each do |k, v|
        begin
          si[k] = v unless si[k] == v
        rescue StandardError
          nil # read-only keys
        end
      end
    end

    def self.sc_ro_apply(settings)
      ro = model.rendering_options
      settings.each do |k, v|
        begin
          ro[k] = v unless ro[k] == v
        rescue StandardError
          nil
        end
      end
    end

    # A style file shipped with SketchUp, to make a style from (the API cannot make one from nothing).
    def self.sc_style_file
      year = 2000 + Sketchup.version.to_i
      dirs = []
      dirs << File.join(ENV['ProgramData'], 'SketchUp', "SketchUp #{year}", 'SketchUp', 'Styles') if ENV['ProgramData']
      dirs << "/Library/Application Support/SketchUp #{year}/SketchUp/Styles"
      res = Sketchup.respond_to?(:get_resource_path) ? Sketchup.get_resource_path('').to_s : ''
      dirs << File.expand_path(File.join(res, '..', 'Content', 'Styles')) unless res.empty?
      dirs << Sketchup.find_support_file('Styles')
      files = dirs.compact.map { |d| d.tr('\\', '/') }.select { |d| File.directory?(d) }.flat_map do |d|
        Dir.glob(File.join(d, '**', '*.style'))
      end
      files = files.sort
      files.find { |f| File.basename(f) =~ /default style/i } || files.find { |f| File.basename(f) =~ /simple style/i } ||
        files.find { |f| File.basename(f) =~ /\A00/ } || files.find { |f| f =~ %r{/default styles/}i } || files.first
    rescue StandardError
      nil
    end

    # The ceiling plan's style: the user's display settings plus X-ray. A scene applies its style's saved settings,
    # so X-ray needs a style of its own; it is made once and refreshed on every run. Leaves it selected (nil if none).
    def self.sc_xray_style(name, settings, base)
      m = model
      st = m.styles.find { |s| s.get_attribute('su_mcp', 'generated_style') == 'ceiling' }
      fresh = st.nil?
      if fresh
        file = sc_style_file
        return nil unless file
        before = m.styles.to_a
        m.styles.add_style(file, false)
        st = (m.styles.to_a - before).first
        return nil unless st
        st.name = name
        st.set_attribute('su_mcp', 'generated_style', 'ceiling')
      end
      st.set_attribute('su_mcp', 'base_style', base.name) if base
      m.styles.selected_style = st
      sc_ro_apply(settings.merge('ModelTransparency' => true))
      m.styles.update_selected_style
      st.name = name if fresh && st.name != name
      st
    end

    def self.sc_scope(ent, kind, room)
      ent.set_attribute('su_mcp', 'kind', kind)
      ent.set_attribute('su_mcp', 'room', room.to_s)
    end

    # Where to cut an elevation looking along dir: just in front of the wall behind the viewer. Rays from inside the room
    # towards that wall find its inner face (a finish panel or a thick wall drawn in the room group); the cut goes 30 mm in
    # front of the nearest hit within 600 mm of the room's edge. Without a hit: 30 mm inside the edge.
    def self.sc_elev_cut(bb, dir, zf)
      ax = dir[0].nonzero? ? 0 : 1
      cr = 1 - ax
      sign = dir[ax] > 0 ? 1 : -1
      back = sign > 0 ? bb.min[ax] : bb.max[ax]
      depth = bb.max[ax] - bb.min[ax]
      span = bb.max[cr] - bb.min[cr]
      h = [bb.max.z - zf, 100.mm].max
      ray_dir = Geom::Vector3d.new(-dir[0], -dir[1], 0)
      best = nil
      [0.25, 0.5, 0.75].each do |fa|
        [0.6, 0.85].each do |fz|
          c = [0, 0, zf + h * fz]
          c[ax] = bb.center[ax]
          c[cr] = bb.min[cr] + span * fa
          hit = model.raytest([Geom::Point3d.new(*c), ray_dir], true)
          next unless hit
          inward = (hit[0][ax] - back) * sign
          next if inward < -1.mm || inward > [600.mm, depth / 2.0].min
          best = inward if best.nil? || inward < best
        end
      end
      back + sign * ([best || 0, 0].max + 30.mm)
    end

    # Eye and target of a room's perspective at eye height: 12 % in from a corner of the room's box, the first corner
    # that is inside the room (a ray down hits the room, e.g. not the notch of an L-shaped room), towards the opposite one.
    def self.sc_persp(r, bb, zf)
      z = zf + 1600.mm
      [[0, 0], [1, 1], [0, 1], [1, 0]].each do |cx, cy|
        eye = Geom::Point3d.new(cx.zero? ? bb.min.x + bb.width * 0.12 : bb.max.x - bb.width * 0.12,
                                cy.zero? ? bb.min.y + bb.height * 0.12 : bb.max.y - bb.height * 0.12, z)
        hit = model.raytest([eye, Geom::Vector3d.new(0, 0, -1)], true)
        next unless hit && hit[1].include?(r['entity']) && hit[0].z >= bb.min.z - 1.mm
        tgt = Geom::Point3d.new(cx.zero? ? bb.max.x - bb.width * 0.15 : bb.min.x + bb.width * 0.15,
                                cy.zero? ? bb.max.y - bb.height * 0.15 : bb.min.y + bb.height * 0.15, z)
        return [eye, tgt]
      end
      [Geom::Point3d.new(bb.min.x + bb.width * 0.12, bb.min.y + bb.height * 0.12, z),
       Geom::Point3d.new(bb.max.x - bb.width * 0.15, bb.max.y - bb.height * 0.15, z)]
    end

    def self.sc_page(name, kind, room, desc, out)
      pg = model.pages.add(name)
      sc_mark(pg)
      sc_scope(pg, kind, room)
      pg.description = desc.to_s if desc
      out << { 'name' => utf8(pg.name), 'kind' => kind, 'room' => room }
      pg
    end

    # Finished floor level of a set of rooms: top of their FL objects (else the bottom of the box).
    def self.sc_ffl(objs, names, bb)
      tops = objs.select { |o| o['code'] == 'FL' && (names.nil? || names.include?(o['room'])) }.map { |o| o['zmax'] }
      tops.empty? ? bb.min.z : tops.min
    end

    def self.cmd_create_scenes(p)
      m = model
      view = m.active_view
      kinds = Array(p['kinds']).map(&:to_s)
      kinds = %w[plan ceiling floor elevations perspectives] if kinds.empty?
      cut = num(p['cut_height'] || 1200, 'cut_height').mm
      codes = p['codes'].is_a?(Hash) ? p['codes'] : {}
      only = Array(p['rooms']).map(&:to_s)
      snap = cam_snapshot(view.camera)
      vis = {}
      m.layers.each { |l| vis[l] = l.visible? }
      fvis = {}
      sc_all_folders(m.layers).each { |f| fvis[f] = f.visible? }
      old_sp = m.entities.active_section_plane
      ro = m.rendering_options
      settings = {} # the user's display settings (with unsaved style changes), restored at the end
      ro.each { |k, v| settings[k] = v }
      old_style = m.styles.selected_style
      base_style = sc_base_style(old_style)
      old_page = m.pages.selected_page
      old_layer = m.active_layer
      shadow = sc_shadow_snapshot
      axes = m.respond_to?(:axes) ? [m.axes.origin, m.axes.xaxis, m.axes.yaxis, m.axes.zaxis] : nil
      hidden0 = sc_hidden_set
      popts = m.options['PageOptions']
      old_trans = popts ? popts['ShowTransition'] : nil
      out = []
      removed = 0
      notes = []
      sec_tag = nil
      xray = nil
      xray_tried = false
      rooms = levels = objs = lang = w = nil
      unhidden = []
      with_operation('create_scenes') do |_mm|
        begin
          m.active_layer = m.layers[0] # section planes go on their own tag, whatever tag is active
          sc_unhide_levels(m.entities, unhidden)
          ctx = light_ctx.merge('objs' => [], 'kids' => {})
          rooms, levels = rooms_of_model(ctx)
          levels.each { |lv| lv['entity'].set_attribute('su_mcp', 'level', true) }
          want_rooms = only.map { |o| nfc(o) }
          rooms = rooms.select { |r| n = nfc(r['name']); want_rooms.include?(n) || want_rooms.any? { |o| n.end_with?(" / #{o}") } } unless only.empty?
          dc_walk(m.entities, IDENTITY, nil, [], ctx, '', nil, true, [])
          objs = ctx['objs']
          lang = p['language'].to_s
          lang = rooms.any? { |r| n = fold(r['name']); n =~ VI_LETTERS || n =~ VI_WORDS } ? 'vi' : 'en' unless %w[en vi].include?(lang)
          w = SCENE_WORDS[lang].merge(p['labels'].is_a?(Hash) ? p['labels'].reject { |_, v| v.to_s.empty? } : {})
          # generated scenes use the user's style, not the X-ray one when the user is on the ceiling plan
          base_settings = settings
          if base_style != old_style
            m.styles.selected_style = base_style
            base_settings = {}
            ro.each { |k, v| base_settings[k] = v }
          end
          if p['replace'] != false
            # replace what an earlier call made for the same kinds (and, for elevations and views, the same rooms)
            want = kinds.map { |k| { 'elevations' => 'elevation', 'perspectives' => 'perspective' }[k] || k }
            names = rooms.map { |r| r['name'] }
            gone = lambda do |ent|
              next false unless ent.get_attribute('su_mcp', 'generated')
              k = ent.get_attribute('su_mcp', 'kind')
              next true if k.nil?
              next false unless want.include?(k)
              %w[plan floor ceiling].include?(k) || only.empty? || names.include?(ent.get_attribute('su_mcp', 'room').to_s)
            end
            m.pages.to_a.each do |pg|
              next unless gone.call(pg)
              m.pages.erase(pg)
              removed += 1
            end
            m.entities.grep(Sketchup::SectionPlane).each { |sp| sp.erase! if gone.call(sp) }
          end
          sec_tag = sc_section_tag(w['sections'])
          plan_sets = levels.empty? ? [[nil, m.bounds, nil]] : levels.map { |lv| [lv['name'], lv['bounds'], lv] }
          plan_sets.each do |lname, bb, lv|
            next if bb.empty?
            suffix = lname ? " - #{lname}" : ''
            in_level = lname ? rooms_of_level(rooms, lname) : nil
            zf = sc_ffl(objs, in_level, bb)
            ctr = bb.center
            others = lname ? levels.reject { |x| x['name'] == lname || lname.start_with?("#{x['name']} / ") || x['name'].start_with?("#{lname} / ") }.map { |x| x['entity'] } : []
            others.each { |e| e.hidden = true }
            begin
              if kinds.include?('plan')
                sc_tags(vis, fvis, ctx, nil, Array(codes['plan_hide']))
                sc_section(Geom::Point3d.new(ctr.x, ctr.y, zf + cut), Geom::Vector3d.new(0, 0, -1), "#{w['plan']}#{suffix}", sec_tag, 'plan', lname)
                sc_frame(bb, [0, 0, -1], Y_AXIS)
                sc_page("#{w['plan']}#{suffix}", 'plan', lname, nil, out)
              end
              if kinds.include?('floor')
                sc_tags(vis, fvis, ctx, Array(codes['floor_show']), nil)
                sc_section(Geom::Point3d.new(ctr.x, ctr.y, zf + cut), Geom::Vector3d.new(0, 0, -1), "#{w['floor']}#{suffix}", sec_tag, 'floor', lname)
                sc_frame(bb, [0, 0, -1], Y_AXIS)
                sc_page("#{w['floor']}#{suffix}", 'floor', lname, nil, out)
              end
              if kinds.include?('ceiling')
                # seen from above in X-ray with only the ceiling tags: same orientation as the plan, lights visible
                sc_tags(vis, fvis, ctx, Array(codes['ceiling_show']), nil)
                m.entities.active_section_plane = nil
                sc_frame(bb, [0, 0, -1], Y_AXIS)
                begin
                  if xray_tried
                    m.styles.selected_style = xray if xray
                  else
                    xray_tried = true
                    xray = sc_xray_style("#{w['ceiling']} (X-ray)", base_settings, base_style)
                  end
                  sc_page("#{w['ceiling']}#{suffix}", 'ceiling', lname, nil, out)
                ensure
                  if base_style && base_style.valid? && m.styles.selected_style != base_style
                    m.styles.selected_style = base_style
                    sc_ro_apply(base_settings)
                  end
                end
              end
            ensure
              others.each { |e| e.hidden = false if e.valid? }
            end
          end
          if kinds.include?('elevations') || kinds.include?('perspectives')
            sc_tags(vis, fvis, ctx, nil, Array(codes['view_hide']))
            rooms.each do |r|
              bb = r['bounds']
              next if bb.empty?
              ctr = bb.center
              zf = sc_ffl(objs, [r['name']], bb)
              if kinds.include?('elevations')
                ELEV_SIDES.each do |letter, dir, label|
                  # cut just in front of the wall behind the viewer, keep what is in front of the cut
                  m.entities.active_section_plane = nil
                  v = sc_elev_cut(bb, dir, zf)
                  pt = dir[0].nonzero? ? Geom::Point3d.new(v, ctr.y, ctr.z) : Geom::Point3d.new(ctr.x, v, ctr.z)
                  sc_section(pt, Geom::Vector3d.new(*dir), "#{w['elev']} #{r['name']} - #{letter}", sec_tag, 'elevation', r['name'])
                  sc_frame(bb, dir, Z_AXIS)
                  sc_page("#{w['elev']} #{r['name']} - #{letter}", 'elevation', r['name'], "#{w['look']} #{label}", out)
                end
              end
              next unless kinds.include?('perspectives')
              m.entities.active_section_plane = nil
              eye, tgt = sc_persp(r, bb, zf)
              cam = Sketchup::Camera.new(eye, tgt, Z_AXIS)
              cam.perspective = true
              cam.fov = 60.0
              view.camera = cam
              sc_page("#{w['persp']} #{r['name']}", 'perspective', r['name'], nil, out)
            end
          end
        ensure
          # back to the user's state: their scene tab first (without its animation), then their style, display settings,
          # shadows, axes, hidden objects, tags, section and view (selecting the scene re-applied what it saved)
          popts['ShowTransition'] = false if popts
          m.pages.selected_page = old_page if old_page && old_page.valid?
          m.styles.selected_style = old_style if old_style && old_style.valid? && m.styles.selected_style != old_style
          sc_ro_apply(settings)
          sc_shadow_restore(shadow)
          m.axes.set(*axes) if axes && [m.axes.origin, m.axes.xaxis, m.axes.yaxis, m.axes.zaxis] != axes
          now = sc_hidden_set
          now.each { |id, e| e.hidden = false if !hidden0.key?(id) && e.valid? }
          hidden0.each { |id, e| e.hidden = true if !now.key?(id) && e.valid? }
          vis.each { |l, was| l.visible = was if l.valid? && l.visible? != was }
          fvis.each { |f, was| f.visible = was if f.valid? && f.respond_to?(:visible=) && f.visible? != was }
          m.entities.active_section_plane = old_sp && old_sp.valid? ? old_sp : nil
          view.camera = snap
          popts['ShowTransition'] = old_trans if popts && !old_trans.nil?
          m.active_layer = old_layer if old_layer && old_layer.valid?
        end
      end
      if kinds.include?('ceiling') && out.any? { |x| x['kind'] == 'ceiling' } && xray.nil?
        notes << 'No SketchUp style file was found to give the ceiling plan an X-ray style of its own: turn on X-ray ' \
                 '(View > Face Style > X-ray) when you look at it.'
      end
      unless settings['DisplaySectionCuts']
        notes << 'Section cuts are turned off (View > Section Cuts): turn them on to see the plans and elevations cut.'
      end
      if rooms.empty? && (kinds & %w[elevations perspectives]).any?
        notes << 'No rooms found (named groups without a tag holding tagged objects): no elevations or perspectives.'
      end
      { 'scenes' => out, 'removed_old' => removed, 'rooms' => rooms.map { |r| r['name'] },
        'levels' => levels.map { |l| l['name'] }, 'language' => lang,
        'section_tag' => sec_tag && sec_tag.valid? ? utf8(sec_tag.name) : nil,
        'ceiling_style' => xray && xray.valid? ? utf8(xray.name) : nil, 'notes' => notes }
    end

    def self.rooms_of_level(rooms, lname)
      rooms.select { |r| r['level'] == lname || r['name'].start_with?("#{lname} / ") }.map { |r| r['name'] }
    end

    # ------------------------------------------------------------------
    # check_design: design checks on the tagged objects (read only). Objects are taken like interior_takeoff
    # counts them (outermost object per tag) with their bounding box in their own axes, in world coordinates.
    # ------------------------------------------------------------------
    def self.dc_box(e, wt)
      bb = e.definition.bounds
      return nil if bb.empty?
      a = wt.to_a
      w = a[15].to_f
      w = 1.0 if w.abs < 1e-12
      cols = [[a[0], a[1], a[2]], [a[4], a[5], a[6]], [a[8], a[9], a[10]]].map { |v| v.map { |x| x / w } }
      ext = [bb.width, bb.height, bb.depth]
      axes = []
      half = []
      3.times do |i|
        len = Math.sqrt(cols[i][0]**2 + cols[i][1]**2 + cols[i][2]**2)
        len = 1.0 if len < 1e-12
        axes << Geom::Vector3d.new(cols[i][0] / len, cols[i][1] / len, cols[i][2] / len)
        half << ext[i] * len / 2.0
      end
      ctr = bb.center.transform(wt)
      zh = (0..2).inject(0.0) { |s, i| s + axes[i].z.abs * half[i] }
      up = (0..2).max_by { |i| axes[i].z.abs }
      hz = (0..2).to_a - [up]
      { 'c' => ctr, 'ax' => axes, 'h' => half, 'zmin' => ctr.z - zh, 'zmax' => ctr.z + zh, 'up' => up,
        'height' => 2 * half[up], 'plan' => hz.map { |i| 2 * half[i] }, 'thick' => 2 * half.min }
    end

    # Overlap of two oriented boxes (separating axis test): the distance needed to push them apart, 0 or less
    # when they do not interpenetrate.
    def self.dc_overlap(a, b)
      d = b['c'] - a['c']
      best = nil
      test = lambda do |l|
        ra = (0..2).inject(0.0) { |s, i| s + a['h'][i] * dot(a['ax'][i], l).abs }
        rb = (0..2).inject(0.0) { |s, i| s + b['h'][i] * dot(b['ax'][i], l).abs }
        ra + rb - dot(d, l).abs
      end
      (a['ax'] + b['ax']).each do |l|
        o = test.call(l)
        return o if o <= 0
        best = o if best.nil? || o < best
      end
      # the 9 edge-edge axes only when the 6 face axes do not separate the boxes
      a['ax'].each do |x|
        b['ax'].each do |y|
          v = x.cross(y)
          next unless v.length > 1e-6
          o = test.call(v.normalize)
          return o if o <= 0
          best = o if o < best
        end
      end
      best
    end

    # World axis-aligned plan box of an oriented box: [minx, maxx, miny, maxy].
    def self.dc_aabb(o)
      ex = (0..2).inject(0.0) { |s, i| s + o['ax'][i].x.abs * o['h'][i] }
      ey = (0..2).inject(0.0) { |s, i| s + o['ax'][i].y.abs * o['h'][i] }
      [o['c'].x - ex, o['c'].x + ex, o['c'].y - ey, o['c'].y + ey]
    end

    def self.dc_aabb_apart?(a, b, margin = 0.0)
      a[0] > b[1] + margin || b[0] > a[1] + margin || a[2] > b[3] + margin || b[2] > a[3] + margin
    end

    # Pairs whose boxes come within `margin` of each other in plan and overlap in height (sweep along x): keeps large
    # models fast, and objects of different levels apart.
    def self.dc_near_pairs(list, margin)
      boxes = list.map { |o| [o, dc_aabb(o)] }.sort_by { |_, b| b[0] }
      out = []
      boxes.each_with_index do |(a, ba), i|
        j = i + 1
        while j < boxes.size && boxes[j][1][0] <= ba[1] + margin
          b, bb = boxes[j]
          out << [a, b] if bb[2] <= ba[3] + margin && ba[2] <= bb[3] + margin && a['zmin'] < b['zmax'] && b['zmin'] < a['zmax']
          j += 1
        end
      end
      out
    end

    # Plan footprint of a box: 4 corners (x, y) of its two horizontal-most axes.
    def self.dc_footprint(b)
      i, j = ((0..2).to_a - [b['up']])
      c = b['c']
      u = b['ax'][i]
      v = b['ax'][j]
      hu = b['h'][i]
      hv = b['h'][j]
      [[1, 1], [1, -1], [-1, -1], [-1, 1]].map { |s, t| [c.x + s * u.x * hu + t * v.x * hv, c.y + s * u.y * hu + t * v.y * hv] }
    end

    def self.dc_seg_dist(p, a, b)
      dx = b[0] - a[0]
      dy = b[1] - a[1]
      l2 = dx * dx + dy * dy
      t = l2 > 0 ? (((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2) : 0.0
      t = [[t, 0.0].max, 1.0].min
      Math.sqrt((p[0] - a[0] - t * dx)**2 + (p[1] - a[1] - t * dy)**2)
    end

    def self.dc_inside(p, poly)
      sign = nil
      poly.each_with_index do |a, k|
        b = poly[(k + 1) % poly.size]
        cr = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])
        next if cr.abs < 1e-9
        s = cr > 0
        return false if !sign.nil? && s != sign
        sign = s
      end
      true
    end

    # Plan distance (inches) between two convex footprints; 0 when they overlap or cross.
    def self.dc_plan_dist(pa, pb)
      return 0.0 if pa.any? { |p| dc_inside(p, pb) } || pb.any? { |p| dc_inside(p, pa) }
      pa.each_with_index do |a1, i|
        a2 = pa[(i + 1) % 4]
        pb.each_with_index { |b1, j| return 0.0 if seg_cross?(a1, a2, b1, pb[(j + 1) % 4]) }
      end
      best = nil
      [[pa, pb], [pb, pa]].each do |p1, p2|
        p1.each do |p|
          p2.each_with_index do |a, k|
            dd = dc_seg_dist(p, a, p2[(k + 1) % p2.size])
            best = dd if best.nil? || dd < best
          end
        end
      end
      best
    end

    def self.dc_walk(ents, tr, key, counted, ctx, room, culprit, pure, anc, defn0 = nil)
      kids = if defn0
               (ctx['kids'] ||= {})[defn0] ||= ents.select { |x| mt_container?(x) }
             else
               ents.select { |x| mt_container?(x) }
             end
      kids.each do |e|
        ekey = mt_key(e, key, ctx)
        next if mt_excluded?(ekey, ctx) || mt_skip(e, ekey, ctx)
        wt = tr * e.transformation
        nm = utf8(e.name).strip
        defn = e.definition
        if ekey == 'Untagged' || (key.nil? && mt_code(ekey, ctx).nil? && mt_holds_code?(defn, ctx))
          if !nm.empty? && (room.empty? || pure) && (culprit.nil? || mt_holds_code?(defn, ctx))
            dc_walk(defn.entities, wt, nil, counted, ctx, room.empty? ? nm : "#{room} / #{nm}", nil, mt_pure?(defn, ctx),
                    anc + [e.entityID], defn)
          else
            dc_walk(defn.entities, wt, nil, counted, ctx, room, ekey == 'Untagged' ? (culprit || e) : culprit, nm.empty? ? pure : false,
                    anc + [e.entityID], defn)
          end
          next
        end
        first = !counted.include?(ekey)
        if first && mt_wrapper?(defn, ekey, ctx)
          dc_walk(defn.entities, wt, ekey, counted, ctx, room, culprit, false, anc + [e.entityID], defn)
          next
        end
        eroom = room
        if first
          eroom = mt_room_from_name(nm, ekey, ctx) if room.empty?
          box = dc_box(e, wt)
          if box
            label = nm.empty? ? utf8(defn.name) : nm
            ctx['objs'] << box.merge('id' => e.entityID, 'name' => label, 'def' => utf8(defn.name), 'tag' => ekey,
                                     'code' => mt_code(ekey, ctx), 'room' => eroom, 'path' => anc + [e.entityID], 'ent' => e, 'wt' => wt)
          end
        end
        # nothing below an item matters unless it holds another tagged item
        next unless mt_holds_code?(defn, ctx)
        dc_walk(defn.entities, wt, ekey, first ? counted + [ekey] : counted, ctx, eroom, culprit, false, anc + [e.entityID], defn)
      end
    end

    # Levels of the faces of some objects that look up (sign 1) or down (-1): [{z, area (m2), obj}] with z in inches, faces
    # within 5 mm of each other being one level. A sloped face counts at its highest (up) or lowest (down) point; board
    # edges (narrower than STRIP_W) are left out.
    def self.dc_levels(objs, sign)
      lv = {}
      objs.each { |o| dc_level_faces(o['ent'].definition.entities, o['wt'], sign, lv, o, 0) if o['ent'] && o['ent'].valid? }
      lv.values.map { |e| { 'z' => e[1] / e[0], 'area' => e[0], 'obj' => e[2] } }
    end

    def self.dc_level_faces(ents, tr, sign, lv, obj, depth)
      a = tr.to_a
      mirror = a[0] * (a[5] * a[10] - a[9] * a[6]) - a[4] * (a[1] * a[10] - a[9] * a[2]) + a[8] * (a[1] * a[6] - a[5] * a[2]) < 0
      ents.each do |x|
        if x.is_a?(Sketchup::Face)
          pos = {}
          wz = world_normal(x, tr, pos).z * (mirror ? -1 : 1)
          next unless wz * sign > 0.17
          zs = x.vertices.map { |vx| (pos[vx] ||= vx.position.transform(tr)).z }
          ar = x.area(tr)
          per = x.edges.inject(0.0) { |sum, e| sum + (pos[e.start] ||= e.start.position.transform(tr)).distance(pos[e.end] ||= e.end.position.transform(tr)) }
          next if mt_strip?(ar, per)
          z = sign > 0 ? zs.max : zs.min
          e = (lv[(to_mm(z) / 5.0).round] ||= [0.0, 0.0, obj, 0.0])
          m2 = ar * IN2_TO_M2
          e[0] += m2
          e[1] += z * m2
          if m2 > e[3]
            e[2] = obj
            e[3] = m2
          end
        elsif mt_container?(x) && !x.hidden? && untagged?(x.layer) && depth < 8 # not a light or a grille tagged apart
          dc_level_faces(x.definition.entities, tr * x.transformation, sign, lv, obj, depth + 1)
        end
      end
    end

    def self.cmd_check_design(p)
      lim = p['limits'].is_a?(Hash) ? p['limits'] : {}
      g = lambda { |k, d| (lim[k] || d).to_f.mm }
      min_h = g.call('min_ceiling_height_mm', 2400)
      min_local = g.call('min_local_height_mm', 2100)
      min_dw = g.call('min_door_width_mm', 700)
      min_dh = g.call('min_door_height_mm', 1950)
      min_pass = g.call('min_passage_mm', 600)
      min_low = g.call('min_passage_low_mm', 300)
      ignore_gap = g.call('ignore_gap_mm', 100)
      tol = g.call('clash_tolerance_mm', 10)
      max_wall = g.call('max_wall_thickness_mm', 600)
      checks = Array(p['checks']).map(&:to_s)
      checks = %w[ceiling_height doors clashes passages door_clearance kitchen] if checks.empty?
      groups = p['groups'].is_a?(Hash) ? p['groups'] : {}
      furn = Array(groups['furniture'] || %w[FN JN EQ SN])
      wallc = Array(groups['walls'] || %w[WL PA GL EX])
      built_in = Array(groups['built_in'] || %w[EQ SN])
      sliding = Array(p['sliding_words']).map { |x| fold(x) }
      ctx = light_ctx.merge('hidden' => p['include_hidden'] ? true : false,
                            'exclude' => Array(p['exclude_codes']).map { |c| c.to_s.upcase }, 'objs' => [])
      dc_walk(model.entities, IDENTITY, nil, [], ctx, '', nil, true, [])
      objs = ctx['objs']
      issues = []
      mm = lambda { |v| to_mm(v).round }
      ref = lambda { |o| { 'id' => o['id'], 'name' => o['name'], 'tag' => o['tag'] } }
      inside = lambda { |p, q| p.size < q.size && q[0, p.size] == p }
      nested = lambda { |a, b| inside.call(a['path'], b['path']) || inside.call(b['path'], a['path']) }
      by_room = objs.group_by { |o| o['room'] }
      floor_z = {}
      by_room.each do |room, list|
        fl = list.select { |o| o['code'] == 'FL' }
        floor_z[room] = fl.empty? ? list.map { |o| o['zmin'] }.min : fl.map { |o| o['zmax'] }.max
      end
      skipped_checks = [] # checks that could not run, so that "no issue" is not read as "compliant"
      if checks.include?('ceiling_height')
        bare = []
        by_room.each do |room, list|
          next if room.to_s.empty?
          fl = list.select { |o| o['code'] == 'FL' }
          cl = list.select { |o| o['code'] == 'CL' }
          if fl.empty? || cl.empty?
            bare << room
            next
          end
          # levels of the real surfaces: the floor level is the one most of the floor finish lies at (a stair or a
          # platform does not raise it), the main ceiling the level most of the ceiling lies at (a bulkhead in the same
          # group does not lower it), the local height the lowest level of some size
          fl_lv = dc_levels(fl, 1)
          fl_lv = dc_levels(fl, -1) if fl_lv.empty? # a floor drawn as faces looking down
          cl_lv = dc_levels(cl, -1)
          cl_lv = dc_levels(cl, 1) if cl_lv.empty? # a ceiling drawn as faces looking up
          if fl_lv.empty? || cl_lv.empty?
            bare << room
            next
          end
          ffl = fl_lv.max_by { |lv| lv['area'] }['z']
          total = cl_lv.inject(0.0) { |sum, lv| sum + lv['area'] }
          main = cl_lv.max_by { |lv| lv['area'] }
          # no level holds a good part of the ceiling (sloped planks, a vault): its lowest point counts
          main = cl_lv.min_by { |lv| lv['z'] } if main['area'] < 0.3 * total
          clear = main['z'] - ffl
          if clear < min_h - 0.5.mm
            issues << { 'check' => 'ceiling_height', 'severity' => 'warning', 'room' => room, 'value_mm' => mm.call(clear),
                        'limit_mm' => mm.call(min_h), 'objects' => [ref.call(main['obj'])] }
          end
          low = cl_lv.select { |lv| lv['area'] >= [0.05, 0.02 * total].max }.min_by { |lv| lv['z'] } || main
          lclear = low['z'] - ffl
          next unless lclear < min_local - 0.5.mm && low['z'] < main['z'] - 0.5.mm
          issues << { 'check' => 'ceiling_height_local', 'severity' => 'warning', 'room' => room, 'value_mm' => mm.call(lclear),
                      'limit_mm' => mm.call(min_local), 'area_m2' => low['area'].round(2), 'objects' => [ref.call(low['obj'])] }
        end
        unless bare.empty?
          skipped_checks << "Ceiling height not checked in #{bare.first(20).join(', ')}#{bare.size > 20 ? ', ...' : ''}: " \
                            'the room needs a floor finish (FL) and a ceiling (CL) object.'
        end
        if by_room.keys.all? { |r| r.to_s.empty? } && !objs.empty?
          skipped_checks << 'Ceiling heights not checked: no rooms (named groups without a tag that hold the tagged objects).'
        end
      end
      doors = objs.select { |o| o['code'] == 'DR' }
      if checks.include?('doors')
        doors.each do |o|
          width = o['plan'].max
          if width < min_dw - 0.5.mm
            issues << { 'check' => 'door_width', 'severity' => 'warning', 'room' => o['room'], 'value_mm' => mm.call(width),
                        'limit_mm' => mm.call(min_dw), 'objects' => [ref.call(o)] }
          end
          next unless o['height'] < min_dh - 0.5.mm
          issues << { 'check' => 'door_height', 'severity' => 'warning', 'room' => o['room'], 'value_mm' => mm.call(o['height']),
                      'limit_mm' => mm.call(min_dh), 'objects' => [ref.call(o)] }
        end
      end
      is_f = lambda { |o| furn.include?(o['code']) }
      fobjs = objs.select { |o| is_f.call(o) && o['height'] > 50.mm } # rugs and other flat pieces are not checked
      wall_all = objs.select { |o| wallc.include?(o['code']) }
      # a wall object must be one thin run to be checked; a whole flat or room drawn as one group is listed instead
      wobjs = wall_all.select { |o| o['thick'] <= max_wall }
      not_checked = (wall_all - wobjs).first(20).map(&ref)
      if checks.include?('clashes')
        pairs = dc_near_pairs(fobjs + wobjs, tol).select do |a, b|
          next false unless is_f.call(a) || is_f.call(b)
          !((built_in.include?(a['code']) && b['code'] == 'JN') || (built_in.include?(b['code']) && a['code'] == 'JN'))
        end
        pairs.each do |a, b|
          next if nested.call(a, b)
          next if a['zmax'] <= b['zmin'] || b['zmax'] <= a['zmin']
          o = dc_overlap(a, b)
          next unless o && o > tol
          # two pieces of furniture overlapping may be intended (a chair under a table): info only
          sev = is_f.call(a) && is_f.call(b) ? 'info' : 'warning'
          issues << { 'check' => 'clash', 'severity' => sev, 'room' => a['room'], 'value_mm' => mm.call(o),
                      'limit_mm' => mm.call(tol), 'objects' => [ref.call(a), ref.call(b)] }
          break if issues.size > 500
        end
      end
      if checks.include?('passages')
        big = fobjs.select do |o|
          fz = floor_z[o['room']] || o['zmin']
          o['height'] >= 300.mm && o['zmin'] - fz < 300.mm && (o['plan'].max >= 1000.mm || o['plan'][0] * o['plan'][1] >= 0.4 / IN2_TO_M2)
        end
        tall_walls = wobjs.select { |o| o['height'] >= 1000.mm }
        bigset = {}
        big.each { |o| bigset[o['id']] = true }
        fp = {}
        dc_near_pairs(big + tall_walls, min_pass).each do |a, b|
          next unless bigset[a['id']] || bigset[b['id']]
          next if nested.call(a, b) || a['room'] != b['room']
          wall_pair = !(bigset[a['id']] && bigset[b['id']])
          piece = bigset[a['id']] ? a : b
          other = piece.equal?(a) ? b : a
          low = piece['height'] < 550.mm || (!wall_pair && other['height'] < 550.mm)
          next if wall_pair && low # a bed or a low unit against a wall: the gap is not a passage
          limit = low ? min_low : min_pass
          d = dc_plan_dist(fp[a.object_id] ||= dc_footprint(a), fp[b.object_id] ||= dc_footprint(b))
          next unless d > ignore_gap && d < limit
          issues << { 'check' => 'passage', 'severity' => 'warning', 'room' => a['room'], 'value_mm' => mm.call(d),
                      'limit_mm' => mm.call(limit), 'objects' => [ref.call(a), ref.call(b)] }
        end
      end
      if checks.include?('door_clearance')
        doors.each do |dr|
          label = fold("#{dr['name']} #{dr['def']} #{dr['tag']}")
          next if sliding.any? { |x| label.include?(x) } # sliding and pocket doors do not swing
          hz = (0..2).to_a - [dr['up']]
          thin = hz.min_by { |i| dr['h'][i] }
          wide = (hz - [thin]).first
          wd = dr['h'][wide] * 2
          depth = wd > 1200.mm ? wd / 2.0 : wd # a double door: each leaf sweeps half the width
          hits = []
          [-1, 1].each do |side|
            c = dr['c'].offset(dr['ax'][thin], side * (dr['h'][thin] + depth / 2.0))
            zone = { 'c' => c, 'ax' => dr['ax'], 'h' => dr['h'].dup.tap { |h| h[thin] = depth / 2.0 } }
            zb = dc_aabb(zone)
            blocked = fobjs.select do |f|
              next false if nested.call(f, dr) || dc_aabb_apart?(zb, f['aabb'] ||= dc_aabb(f))
              o = dc_overlap(zone, f)
              o && o > tol
            end
            hits << blocked
          end
          next if hits.all?(&:empty?)
          sev = hits.none?(&:empty?) ? 'warning' : 'info' # both sides blocked: the door cannot open either way
          hits.flatten.uniq.each do |f|
            issues << { 'check' => 'door_clearance', 'severity' => sev, 'room' => f['room'], 'value_mm' => mm.call(depth),
                        'limit_mm' => mm.call(depth), 'objects' => [ref.call(dr), ref.call(f)] }
          end
        end
      end
      kitchen = []
      if checks.include?('kitchen')
        objs.each do |o|
          next unless %w[EQ SN JN FN].include?(o['code']) && !o['room'].to_s.empty?
          kitchen << { 'id' => o['id'], 'name' => o['name'], 'def' => o['def'], 'tag' => o['tag'], 'code' => o['code'],
                       'room' => o['room'], 'x_mm' => to_mm(o['c'].x), 'y_mm' => to_mm(o['c'].y) }
        end
      end
      rooms = objs.map { |o| o['room'] }.uniq.reject { |r| r.to_s.empty? }
      { 'issues' => issues, 'kitchen_items' => kitchen, 'objects_checked' => objs.size, 'rooms' => rooms, 'checks' => checks,
        'walls_not_checked' => not_checked, 'not_checked' => skipped_checks, 'hidden' => ctx['skipped'].values }
    end

    # Text for word matching: NFC (macOS file names are NFD) and lower case (Unicode from Ruby 2.4, ASCII only before).
    def self.fold(s)
      t = utf8(s.to_s)
      t = t.unicode_normalize(:nfc) if t.respond_to?(:unicode_normalize)
      t.downcase
    rescue StandardError, LoadError # unicode_normalize loads its tables on first use
      s.to_s.downcase
    end

    # ------------------------------------------------------------------
    # insert_furniture: detailed furniture and a plant built from smooth meshes (rounded boxes, puffy cushions, lathed and
    # lofted shapes, tapered tubes, a tree of leaf instances), as one group with the tag given: one item for the takeoff.
    # Built round the origin with the front towards -Y and the floor at z = 0, then placed. After the furniture library
    # made for a showroom project. mm; one Undo step.
    # ------------------------------------------------------------------
    FW_TYPES = %w[sofa_track_arm swivel_lounge_chair round_glass_coffee_table potted_tree_ficus pillow
                  bed nightstand wardrobe dining_table dining_chair bar_stool kitchen_run kitchen_island tv_unit rug
                  floor_lamp pendant_lamp toilet vanity shower desk curtain wall_art].freeze
    # roles of the home furniture (1.8): default colour, and default material names in both languages
    FW_HOME = {
      'wood' => ['#b08a62', 'Wood oak', 'Gỗ sồi'], 'wood_dark' => ['#4a3a2e', 'Wood dark', 'Gỗ tối màu'],
      'front' => ['#e9e6df', 'Lacquer warm white', 'Sơn trắng ấm'], 'stone' => ['#dcd9d2', 'Stone light', 'Đá sáng màu'],
      'linen' => ['#f1eee8', 'Linen white', 'Vải lanh trắng'], 'duvet' => ['#d9d3c7', 'Linen sand', 'Vải lanh màu cát'],
      'throw' => ['#8a7a66', 'Wool taupe', 'Len nâu xám'], 'ceramic' => ['#f4f3ef', 'Sanitary ceramic', 'Sứ vệ sinh'],
      'mirror' => ['#c9d6da', 'Mirror', 'Gương'], 'steel' => ['#b9bcbf', 'Stainless steel', 'Inox'],
      'screen' => ['#151617', 'Glass black', 'Kính đen'], 'rug' => ['#cfc8bb', 'Rug wool', 'Thảm len'],
      'shade' => ['#f3ead8', 'Lamp shade', 'Chụp đèn'], 'curtain' => ['#e6e1d8', 'Curtain sheer', 'Rèm voan'],
      'canvas' => ['#efe9dd', 'Canvas', 'Vải canvas']
    }.freeze
    FW_SMOOTH = 12 # Geom::PolygonMesh::AUTO_SOFTEN | SMOOTH_SOFT_EDGES
    FW_COLORS = { 'fabric' => '#968f88', 'metal' => '#2d2d2d', 'glass' => '#cde4e4', 'pot' => '#e8e6e0', 'soil' => '#3e2e22',
                  'bark' => '#604a36', 'leaf' => '#3a6830', 'pillow' => '#e2d8c4', 'pillow2' => '#b09678', 'paper' => '#eeece4',
                  'paper2' => '#a82c28' }.merge(Hash[FW_HOME.map { |k, v| [k, v[0]] }]).freeze
    FW_NAMES = {
      'en' => { 'fabric' => 'Fabric warm grey', 'metal' => 'Metal black', 'glass' => 'Glass clear', 'pot' => 'Ceramic white',
                'soil' => 'Soil', 'bark' => 'Bark', 'leaf' => 'Leaf green', 'pillow' => 'Fabric cream', 'pillow2' => 'Fabric caramel',
                'paper' => 'Paper white', 'paper2' => 'Paper red' }.merge(Hash[FW_HOME.map { |k, v| [k, v[1]] }]),
      'vi' => { 'fabric' => 'Vải xám ấm', 'metal' => 'Kim loại đen', 'glass' => 'Kính trong', 'pot' => 'Gốm trắng',
                'soil' => 'Đất trồng', 'bark' => 'Vỏ cây', 'leaf' => 'Lá xanh', 'pillow' => 'Vải kem', 'pillow2' => 'Vải nâu caramel',
                'paper' => 'Giấy trắng', 'paper2' => 'Giấy đỏ' }.merge(Hash[FW_HOME.map { |k, v| [k, v[2]] }])
    }.freeze
    FW_WORDS = {
      'en' => { 'leg' => 'leg', 'base' => 'base', 'arm' => 'arm', 'back' => 'back', 'seat' => 'seat cushion',
                'back_cushion' => 'back cushion', 'pillow' => 'pillow', 'swivel' => 'swivel', 'column' => 'column',
                'shell' => 'shell', 'top' => 'glass top', 'foot' => 'foot', 'bracket' => 'bracket', 'magazine' => 'magazine',
                'pot' => 'pot', 'soil' => 'soil', 'trunk' => 'trunk', 'branch' => 'branch', 'leaf' => 'Ficus leaf',
                'sofa_track_arm' => 'Sofa', 'swivel_lounge_chair' => 'Swivel lounge chair',
                'round_glass_coffee_table' => 'Round glass coffee table', 'potted_tree_ficus' => 'Ficus tree',
                'tv_unit' => 'TV unit', 'lamp_base' => 'lamp base', 'wall_unit' => 'wall unit',
                'wall_door' => 'wall unit door', 'rose' => 'ceiling rose', 'light' => 'light strip' },
      'vi' => { 'leg' => 'chân', 'base' => 'đế', 'arm' => 'tay', 'back' => 'lưng', 'seat' => 'nệm ngồi',
                'back_cushion' => 'nệm tựa', 'pillow' => 'gối', 'swivel' => 'bầu xoay', 'column' => 'trụ',
                'shell' => 'vỏ ghế', 'top' => 'mặt kính', 'foot' => 'chân đế', 'bracket' => 'tay đỡ', 'magazine' => 'tạp chí',
                'pot' => 'chậu', 'soil' => 'đất', 'trunk' => 'thân', 'branch' => 'cành', 'leaf' => 'Lá cây ficus',
                'sofa_track_arm' => 'Sofa', 'swivel_lounge_chair' => 'Ghế xoay', 'round_glass_coffee_table' => 'Bàn trà kính tròn',
                'potted_tree_ficus' => 'Cây ficus',
                'bed' => 'Giường', 'nightstand' => 'Tab đầu giường', 'wardrobe' => 'Tủ áo', 'dining_table' => 'Bàn ăn',
                'dining_chair' => 'Ghế ăn', 'bar_stool' => 'Ghế bar', 'kitchen_run' => 'Tủ bếp', 'kitchen_island' => 'Đảo bếp',
                'tv_unit' => 'Kệ TV', 'rug' => 'thảm', 'floor_lamp' => 'Đèn cây', 'pendant_lamp' => 'Đèn thả', 'toilet' => 'Bồn cầu',
                'vanity' => 'Tủ lavabo', 'shower' => 'Buồng tắm đứng', 'desk' => 'Bàn làm việc', 'curtain' => 'rèm',
                'wall_art' => 'Tranh treo tường', 'frame' => 'khung', 'headboard' => 'đầu giường', 'mattress' => 'nệm',
                'duvet' => 'chăn', 'throw' => 'khăn phủ', 'body' => 'thùng tủ', 'drawer' => 'ngăn kéo', 'handle' => 'tay nắm',
                'lamp_base' => 'chân đèn', 'shade' => 'chụp đèn', 'plinth' => 'chân tủ', 'door' => 'cánh', 'apron' => 'giằng',
                'fridge' => 'tủ lạnh', 'joint' => 'khe', 'worktop' => 'mặt đá', 'sink' => 'chậu rửa', 'bowl' => 'lòng chậu',
                'tap' => 'vòi', 'hob' => 'bếp từ', 'ring' => 'vùng nấu', 'splashback' => 'ốp tường bếp', 'wall_unit' => 'tủ trên',
                'wall_door' => 'cánh tủ trên', 'light' => 'đèn hắt', 'hood' => 'hút mùi', 'panel' => 'tấm ốp', 'screen' => 'màn hình',
                'vase' => 'bình', 'book' => 'sách', 'border' => 'viền', 'rose' => 'đế trần', 'cord' => 'dây',
                'cistern' => 'két nước', 'button' => 'nút xả', 'basin' => 'chậu', 'mirror' => 'gương', 'tray' => 'khay tắm',
                'glass' => 'kính', 'head' => 'bát sen', 'rail' => 'thanh treo', 'canvas' => 'tranh', 'motif' => 'họa tiết', 'tabletop' => 'mặt bàn', 'lid' => 'nắp' }
    }.freeze

    def self.fw_pt(x, y, z)
      Geom::Point3d.new(x.to_f.mm, y.to_f.mm, z.to_f.mm)
    end

    # verts [[x, y, z] mm], faces [[i, j, k(, l)]] counter-clockwise seen from outside. Curved quads are rarely planar and
    # SketchUp drops non-planar polygons (leaving loose edges): every polygon is split into a triangle fan.
    def self.fw_mesh(ents, name, material, verts, faces, smooth = true, back = nil)
      pm = Geom::PolygonMesh.new(verts.size, faces.size * 2)
      idx = verts.map { |v| pm.add_point(fw_pt(*v)) }
      faces.each do |f|
        (1...(f.size - 1)).each { |k| pm.add_polygon(idx[f[0]], idx[f[k]], idx[f[k + 1]]) }
      end
      g = ents.add_group
      g.name = name if name
      g.entities.add_faces_from_mesh(pm, smooth ? FW_SMOOTH : 0, material, back)
      fw_soften(g.entities) if smooth
      g
    end

    # Soften and smooth the edges whose faces meet at less than max_deg (the mesh flags alone do not).
    def self.fw_soften(ents, max_deg = 50)
      lim = max_deg.degrees
      ents.each do |e|
        next unless e.is_a?(Sketchup::Edge)
        fs = e.faces
        e.soft = e.smooth = true if fs.size == 2 && fs[0].normal.angle_between(fs[1].normal) < lim
      end
    end

    def self.fw_clamp(v, lo, hi)
      v < lo ? lo : (v > hi ? hi : v)
    end

    def self.fw_axis_samples(h, r, m)
      d = (0..m).map { |k| r * Math.tan(Math::PI / 4 * k / m) }
      (d.reverse.map { |x| -h + r - x } + d.map { |x| h - r + x }).uniq
    end

    # Rounded box centred at the origin: half sizes hx, hy, hz, edge radius r (mm).
    def self.fw_rounded_box_mesh(hx, hy, hz, r, m = 4)
      r = [r, hx, hy, hz].min * 0.999
      sx = fw_axis_samples(hx, r, m)
      sy = fw_axis_samples(hy, r, m)
      sz = fw_axis_samples(hz, r, m)
      verts = []
      faces = []
      shape = lambda do |x, y, z|
        ix = fw_clamp(x, -(hx - r), hx - r)
        iy = fw_clamp(y, -(hy - r), hy - r)
        iz = fw_clamp(z, -(hz - r), hz - r)
        dx = x - ix
        dy = y - iy
        dz = z - iz
        l = Math.sqrt(dx * dx + dy * dy + dz * dz)
        l < 1e-9 ? [x, y, z] : [ix + dx / l * r, iy + dy / l * r, iz + dz / l * r]
      end
      side = lambda do |us, vs, fn|
        base = verts.size
        us.each { |u| vs.each { |v| verts << shape.call(*fn.call(u, v)) } }
        nv = vs.size
        (us.size - 1).times do |i|
          (nv - 1).times do |j|
            a = base + i * nv + j
            faces << [a, a + nv, a + nv + 1, a + 1]
          end
        end
      end
      side.call(sy, sz, lambda { |u, v| [hx, u, v] })
      side.call(sz, sy, lambda { |u, v| [-hx, v, u] })
      side.call(sz, sx, lambda { |u, v| [v, hy, u] })
      side.call(sx, sz, lambda { |u, v| [u, -hy, v] })
      side.call(sx, sy, lambda { |u, v| [u, v, hz] })
      side.call(sy, sx, lambda { |u, v| [v, u, -hz] })
      [verts, faces]
    end

    def self.fw_rounded_box(ents, name, material, mn, mx, r, tr = nil)
      c = [(mn[0] + mx[0]) / 2.0, (mn[1] + mx[1]) / 2.0, (mn[2] + mx[2]) / 2.0]
      v, f = fw_rounded_box_mesh((mx[0] - mn[0]) / 2.0, (mx[1] - mn[1]) / 2.0, (mx[2] - mn[2]) / 2.0, r)
      g = fw_mesh(ents, name, material, v, f)
      t = Geom::Transformation.translation(fw_pt(*c))
      g.transform!(tr ? t * tr : t)
      g
    end

    # Lathe: profile [[r, z], ...] from the bottom of the axis to its top, turned about the Z axis at (cx, cy).
    def self.fw_lathe(ents, name, material, cx, cy, profile, n = 48)
      verts = []
      faces = []
      rings = profile.map do |r, z|
        if r.abs < 1e-6
          verts << [0, 0, z]
          [verts.size - 1]
        else
          (0...n).map do |j|
            a = 2 * Math::PI * j / n
            verts << [r * Math.cos(a), r * Math.sin(a), z]
            verts.size - 1
          end
        end
      end
      rings.each_cons(2) do |lo, hi|
        n.times do |j|
          j1 = (j + 1) % n
          faces << if lo.size == 1 then [lo[0], hi[j1], hi[j]]
                   elsif hi.size == 1 then [lo[j], lo[j1], hi[0]]
                   else [lo[j], lo[j1], hi[j1], hi[j]]
                   end
        end
      end
      g = fw_mesh(ents, name, material, verts, faces)
      g.transform!(Geom::Transformation.translation(fw_pt(cx, cy, 0)))
      g
    end

    # Profile of a cylinder with filleted top and bottom edges.
    def self.fw_rounded_cyl(r, z0, z1, f, seg = 5, r_top = nil)
      r_top ||= r
      pts = [[0, z0]]
      seg.times { |k| a = Math::PI / 2 * (k + 1) / seg; pts << [r - f + f * Math.sin(a), z0 + f - f * Math.cos(a)] }
      seg.times { |k| a = Math::PI / 2 * (k + 1) / seg; pts << [r_top - f + f * Math.cos(a), z1 - f + f * Math.sin(a)] }
      pts << [0, z1]
    end

    def self.fw_taper_bar(ents, name, material, length, w0, w1, h0, h1, tr)
      v = []
      [[0, w0, h0], [length, w1, h1]].each { |x, w, h| v += [[x, -w / 2.0, 0], [x, w / 2.0, 0], [x, w / 2.0, h], [x, -w / 2.0, h]] }
      f = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]]
      g = fw_mesh(ents, name, material, v, f, false)
      g.transform!(tr)
      g
    end

    # Tube along a polyline [[x, y, z]...] with one radius per point. Each ring's frame is carried on from the previous
    # one (parallel transport), so consecutive rings never turn against each other.
    def self.fw_tube(ents, name, material, pts, radii, n = 10)
      verts = []
      faces = []
      u = nil
      pts.each_with_index do |p, i|
        q = pts[[i + 1, pts.size - 1].min]
        o = pts[[i - 1, 0].max]
        d = Geom::Vector3d.new(q[0] - o[0], q[1] - o[1], q[2] - o[2]).normalize
        if u
          k = u.dot(d)
          v = Geom::Vector3d.new(u.x - d.x * k, u.y - d.y * k, u.z - d.z * k)
          u = v.length > 1e-6 ? v.normalize : nil
        end
        u ||= (d.parallel?(Z_AXIS) ? X_AXIS : Z_AXIS).cross(d).normalize
        w = d.cross(u).normalize
        n.times do |j|
          a = 2 * Math::PI * j / n
          c = Math.cos(a)
          s = Math.sin(a)
          verts << [p[0] + radii[i] * (c * u.x + s * w.x), p[1] + radii[i] * (c * u.y + s * w.y), p[2] + radii[i] * (c * u.z + s * w.z)]
        end
      end
      (pts.size - 1).times { |i| n.times { |j| j1 = (j + 1) % n; faces << [i * n + j, i * n + j1, (i + 1) * n + j1, (i + 1) * n + j] } }
      faces << (0...n).to_a.reverse
      faces << ((pts.size - 1) * n...(pts.size * n)).to_a
      fw_mesh(ents, name, material, verts, faces)
    end

    # Puffy cushion centred at the origin: x = width, y = thickness, z = height.
    def self.fw_pillow_mesh(w, h, t, n = 14, edge = 12.0)
      verts = []
      faces = []
      [-1, 1].each do |side|
        (0..n).each do |i|
          (0..n).each do |j|
            x = -w / 2.0 + w * i / n
            z = -h / 2.0 + h * j / n
            u = 2 * x / w
            v = 2 * z / h
            d = edge + (t / 2.0 - edge) * ([0.0, (1 - u * u) * (1 - v * v)].max**0.55)
            verts << [x * (1 - 0.05 * (1 - v * v)), side * d, z * (1 - 0.05 * (1 - u * u))]
          end
        end
      end
      id = lambda { |s, i, j| s * (n + 1)**2 + i * (n + 1) + j }
      n.times do |i|
        n.times do |j|
          faces << [id.call(0, i, j), id.call(0, i + 1, j), id.call(0, i + 1, j + 1), id.call(0, i, j + 1)]
          faces << [id.call(1, i, j), id.call(1, i, j + 1), id.call(1, i + 1, j + 1), id.call(1, i + 1, j)]
        end
      end
      border = (0...n).map { |i| [i, 0] } + (0...n).map { |j| [n, j] } + n.downto(1).map { |i| [i, n] } + n.downto(1).map { |j| [0, j] }
      border.each_with_index do |a, k|
        b = border[(k + 1) % border.size]
        faces << [id.call(0, *a), id.call(1, *a), id.call(1, *b), id.call(0, *b)]
      end
      [verts, faces]
    end

    # Sofa with track arms: w x d, seats cushions, back cushions tilted 9 degrees, two scatter pillows. Front at -Y.
    def self.fw_sofa(e, w, d, seats, mat, words)
      x0 = -w / 2.0
      x1 = w / 2.0
      y0 = -d / 2.0
      y1 = d / 2.0
      arm = [170.0, w / 8.0].min
      [[x0 + 60, y0 + 80], [x1 - 60, y0 + 80], [x0 + 60, y1 - 60], [x1 - 60, y1 - 60]].each_with_index do |(x, y), i|
        fw_lathe(e, "#{words['leg']} #{i + 1}", mat['metal'], x, y, [[0, 0], [16, 0], [20, 70], [0, 70]], 24)
      end
      fw_rounded_box(e, words['base'], mat['fabric'], [x0 + 10, y0 + 30, 70], [x1 - 10, y1, 300], 25)
      fw_rounded_box(e, "#{words['arm']} 1", mat['fabric'], [x0, y0, 70], [x0 + arm, y1, 620], 45)
      fw_rounded_box(e, "#{words['arm']} 2", mat['fabric'], [x1 - arm, y0, 70], [x1, y1, 620], 45)
      fw_rounded_box(e, words['back'], mat['fabric'], [x0 + arm, y1 - 170, 300], [x1 - arm, y1, 700], 40)
      cw = (w - 2 * arm) / seats
      seats.times do |i|
        a = x0 + arm + i * cw
        fw_rounded_box(e, "#{words['seat']} #{i + 1}", mat['fabric'], [a + 6, y0 + 40, 300], [a + cw - 6, y1 - 170, 460], 55)
        fw_rounded_box(e, "#{words['back_cushion']} #{i + 1}", mat['fabric'], [a + 8, y1 - 360, 440], [a + cw - 8, y1 - 170, 820], 60,
                       Geom::Transformation.rotation(ORIGIN, X_AXIS, -9.degrees))
      end
      pw = [440.0, cw * 0.8].min
      [[x0 + arm + pw / 2 + 25, mat['pillow'], 6], [x1 - arm - pw / 2 - 25, mat['pillow2'], -5]].each_with_index do |(x, m, yaw), i|
        v, f = fw_pillow_mesh(pw, 420, 150)
        pg = fw_mesh(e, "#{words['pillow']} #{i + 1}", m, v, f)
        pg.transform!(Geom::Transformation.translation(fw_pt(x, y1 - 435, 685)) * Geom::Transformation.rotation(ORIGIN, Z_AXIS, yaw.degrees) *
                      Geom::Transformation.rotation(ORIGIN, X_AXIS, -9.degrees))
      end
    end

    # Swivel lounge chair, about 780 mm across: star base, upholstered drum, seat and a lofted shell open at the front (-Y).
    def self.fw_chair(e, mat, words)
      4.times do |k|
        fw_taper_bar(e, "#{words['leg']} #{k + 1}", mat['metal'], 360, 50, 30, 40, 22,
                     Geom::Transformation.rotation(ORIGIN, Z_AXIS, (45 + 90 * k).degrees))
      end
      fw_lathe(e, words['swivel'], mat['metal'], 0, 0, [[0, 0], [55, 0], [45, 60], [0, 60]], 32)
      fw_lathe(e, words['column'], mat['metal'], 0, 0, [[0, 60], [26, 60], [26, 300], [0, 300]], 24)
      fw_lathe(e, words['base'], mat['fabric'], 0, 0, fw_rounded_cyl(355, 280, 410, 35, 5, 375))
      fw_lathe(e, words['seat'], mat['fabric'], 0, -15, fw_rounded_cyl(305, 400, 485, 35))
      # shell with a thickness: high at the back (+Y), open at the front
      n = 48
      rows = 8
      a0 = -22.0
      a1 = 202.0
      th = 60.0
      top = lambda { |a| u = (a - 90.0).abs / ((a1 - a0) / 2); 170 + 300 * (1 - u**1.6) }
      verts = []
      faces = []
      [0, 1].each do |layer|
        (0..n).each do |j|
          a = a0 + (a1 - a0) * j / n
          (0..rows).each do |k|
            t = k.to_f / rows
            r = 360 + 30 * t - layer * th
            verts << [r * Math.cos(a.degrees), r * Math.sin(a.degrees), 360 + t * top.call(a)]
          end
        end
      end
      id = lambda { |l, j, k| l * (n + 1) * (rows + 1) + j * (rows + 1) + k }
      n.times do |j|
        rows.times do |k|
          faces << [id.call(0, j, k), id.call(0, j + 1, k), id.call(0, j + 1, k + 1), id.call(0, j, k + 1)]
          faces << [id.call(1, j, k), id.call(1, j, k + 1), id.call(1, j + 1, k + 1), id.call(1, j + 1, k)]
        end
        faces << [id.call(0, j, rows), id.call(0, j + 1, rows), id.call(1, j + 1, rows), id.call(1, j, rows)]
        faces << [id.call(0, j, 0), id.call(1, j, 0), id.call(1, j + 1, 0), id.call(0, j + 1, 0)]
      end
      rows.times do |k|
        faces << [id.call(0, 0, k), id.call(0, 0, k + 1), id.call(1, 0, k + 1), id.call(1, 0, k)]
        faces << [id.call(0, n, k), id.call(1, n, k), id.call(1, n, k + 1), id.call(0, n, k + 1)]
      end
      fw_mesh(e, words['shell'], mat['fabric'], verts, faces)
    end

    # Round coffee table, 900 mm glass top at 430 mm, column and cross base; decor = three magazines on it.
    def self.fw_table(e, mat, words, decor)
      fw_lathe(e, words['top'], mat['glass'], 0, 0, [[0, 418], [447, 418], [450, 421], [450, 427], [447, 430], [0, 430]], 96)
      fw_lathe(e, words['column'], mat['metal'], 0, 0, [[0, 20], [28, 20], [28, 418], [0, 418]], 24)
      [45, 135].each do |ang|
        rot = Geom::Transformation.rotation(ORIGIN, Z_AXIS, ang.degrees)
        fw_rounded_box(e, words['foot'], mat['metal'], [-360, -20, 0], [360, 20, 22], 6).transform!(rot)
        fw_rounded_box(e, words['bracket'], mat['metal'], [-300, -15, 400], [300, 15, 416], 4).transform!(rot)
      end
      return unless decor
      [[-120, 50, 18, mat['paper']], [-80, 20, 31, mat['paper2']], [170, -120, -12, mat['paper']]].each_with_index do |(dx, dy, ang, m), k|
        z = 430 + 6 * k
        b = fw_rounded_box(e, "#{words['magazine']} #{k + 1}", m, [dx - 120, dy - 160, z], [dx + 120, dy + 160, z + 6], 1.5)
        b.transform!(Geom::Transformation.rotation(fw_pt(dx, dy, 0), Z_AXIS, ang.degrees))
      end
    end

    # One leaf component shared by every plant (made once, found again by its mark); its faces have no material: each
    # plant gives its leaf instances the leaf material.
    def self.fw_leaf_definition(name)
      d = model.definitions.find { |x| x.get_attribute('su_mcp', 'leaf') }
      return [d, nil] if d
      len = 200.0
      wid = 130.0
      s = 10
      v = []
      f = []
      (0..s).each do |i|
        t = i.to_f / s
        w = wid * (Math.sin(Math::PI * [t * 1.05, 1.0].min)**0.7) * (0.55 + 0.55 * t) / 1.1
        z = -0.35 * len * t * t
        v += [[t * len, -w / 2, z + 0.12 * w], [t * len, 0, z], [t * len, w / 2, z + 0.12 * w]]
      end
      s.times { |i| a = i * 3; f << [a, a + 3, a + 4, a + 1]; f << [a + 1, a + 4, a + 5, a + 2] }
      # built in a group turned into a component (a fresh definitions.add can lose its entities in the operation); the
      # temporary instance is kept until the real ones are placed
      tmp = model.active_entities.add_group
      fw_mesh(tmp.entities, nil, nil, v, f, true, nil).explode
      inst = tmp.to_component
      inst.definition.name = name
      inst.definition.set_attribute('su_mcp', 'leaf', true)
      inst.hidden = true
      [inst.definition, inst]
    end

    # Ficus in a tall pot, about 2050 mm high: pot, soil, trunk, five branches and ~360 leaf instances.
    def self.fw_plant(e, mat, words, seed, leaf_name)
      rng = Random.new(seed)
      fw_lathe(e, words['pot'], mat['pot'], 0, 0, [[0, 0], [190, 0], [228, 540], [236, 545], [236, 575], [222, 580], [215, 565], [0, 565]], 64)
      fw_lathe(e, words['soil'], mat['soil'], 0, 0, [[0, 548], [215, 548], [215, 566], [0, 566]], 48)
      fw_tube(e, words['trunk'], mat['bark'], [[0, 0, 550], [10, -10, 850], [-5, 5, 1100], [0, 0, 1250]], [24, 20, 17, 15], 12)
      clusters = [[[0, 0, 1500], 300], [[-150, -100, 1260], 220], [[150, 90, 1300], 230], [[-30, 110, 1780], 210], [[110, -110, 1620], 180]]
      clusters.each_with_index do |(c, _r), i|
        base = [0, 0, c[2] < 1400 ? 1100 : 1220]
        mid = [c[0] / 2.0, c[1] / 2.0, (base[2] + c[2]) / 2.0 + 50]
        tip = [c[0] * 0.85, c[1] * 0.85, base[2] + (c[2] - base[2]) * 0.85]
        fw_tube(e, "#{words['branch']} #{i + 1}", mat['bark'], [base, mid, tip], [12, 8, 4], 8)
      end
      ld, tmp = fw_leaf_definition(leaf_name)
      gauss = lambda { Math.sqrt(-2 * Math.log(1 - rng.rand)) * Math.cos(2 * Math::PI * rng.rand) }
      count = 0
      clusters.each do |c, r|
        (95 * r / 300.0).to_i.times do
          d = Geom::Vector3d.new(gauss.call, gauss.call, gauss.call * 0.8)
          next if d.length < 1e-6
          d.normalize!
          p = Geom::Point3d.new(c[0].mm, c[1].mm, c[2].mm).offset(d, (r * (0.55 + 0.45 * rng.rand)).mm)
          out = d.clone
          out.z -= 0.25
          out.normalize!
          ref = out.parallel?(Z_AXIS) ? X_AXIS : Z_AXIS
          y0 = ref.cross(out).normalize
          z0 = out.cross(y0).normalize
          roll = rng.rand * 1.8 - 0.9
          cr = Math.cos(roll)
          sr = Math.sin(roll)
          ya = Geom::Vector3d.new(y0.x * cr + z0.x * sr, y0.y * cr + z0.y * sr, y0.z * cr + z0.z * sr)
          za = out.cross(ya)
          leaf = e.add_instance(ld, Geom::Transformation.axes(p, out, ya, za) * Geom::Transformation.scaling(0.7 + 0.45 * rng.rand))
          leaf.material = mat['leaf']
          count += 1
        end
      end
      tmp.erase! if tmp && tmp.valid?
      count
    end

    # ------------------------------------------------------------------
    # The furniture of a home (1.8): beds, storage, tables and chairs, a kitchen, sanitary ware, lamps, curtains.
    # Same conventions as above: built round the origin, floor at z = 0, front towards -Y, back (the wall side) at +Y.
    # ------------------------------------------------------------------

    # A board or a carcass with eased edges (a small chamfer that catches the light): 108 triangles.
    def self.fw_board(ents, name, material, mn, mx, r = 3.0)
      hx = (mx[0] - mn[0]) / 2.0
      hy = (mx[1] - mn[1]) / 2.0
      hz = (mx[2] - mn[2]) / 2.0
      v, f = fw_rounded_box_mesh(hx, hy, hz, [r, hx * 0.45, hy * 0.45, hz * 0.45].min, 1)
      g = fw_mesh(ents, name, material, v, f)
      g.transform!(Geom::Transformation.translation(fw_pt((mn[0] + mx[0]) / 2.0, (mn[1] + mx[1]) / 2.0, (mn[2] + mx[2]) / 2.0)))
      g
    end

    # Cabinet fronts along x from xa to xb, about `module_w` wide each, with 3 mm joints: the number of fronts.
    def self.fw_fronts(ents, name, material, xa, xb, y_face, z0, z1, module_w, t = 19.0)
      n = [((xb - xa) / module_w).round, 1].max
      w = (xb - xa) / n
      n.times do |i|
        fw_board(ents, "#{name} #{i + 1}", material, [xa + i * w + 1.5, y_face, z0], [xa + (i + 1) * w - 1.5, y_face + t, z1], 2)
      end
      n
    end

    # A pillow standing at (x, y), its foot at z, leaning back by `lean` degrees, turned by yaw.
    def self.fw_place_pillow(ents, name, material, w, h, t, x, y, z, lean, yaw = 0)
      v, f = fw_pillow_mesh(w, h, t)
      g = fw_mesh(ents, name, material, v, f)
      g.transform!(Geom::Transformation.translation(fw_pt(x, y, z + h / 2.0)) * Geom::Transformation.rotation(ORIGIN, Z_AXIS, yaw.degrees) *
                   Geom::Transformation.rotation(ORIGIN, X_AXIS, -lean.degrees))
      g
    end

    # Bed: w x l is the mattress; platform, mattress, duvet, pillows, a throw, an upholstered headboard hh high at +Y.
    def self.fw_bed(e, w, l, hh, mat, words)
      x0 = -w / 2.0
      x1 = w / 2.0
      y0 = -l / 2.0
      y1 = l / 2.0
      [[x0 + 60, y0 + 60], [x1 - 60, y0 + 60], [x0 + 60, y1 - 60], [x1 - 60, y1 - 60]].each_with_index do |(x, y), i|
        fw_board(e, "#{words['leg']} #{i + 1}", mat['wood_dark'], [x - 30, y - 30, 0], [x + 30, y + 30, 130], 4)
      end
      fw_board(e, words['frame'], mat['wood'], [x0 - 45, y0 - 45, 120], [x1 + 45, y1, 290], 10)
      fw_rounded_box(e, words['headboard'], mat['fabric'], [x0 - 70, y1 - 10, 60], [x1 + 70, y1 + 70, hh], 28)
      fw_rounded_box(e, words['mattress'], mat['linen'], [x0, y0, 280], [x1, y1 - 12, 510], 55)
      fw_rounded_box(e, words['duvet'], mat['duvet'], [x0 - 18, y0 - 12, 430], [x1 + 18, y1 - 640, 560], 48)
      fw_rounded_box(e, words['throw'], mat['throw'], [x0 - 24, y0 - 16, 520], [x1 + 24, y0 + 430, 575], 22)
      n = w >= 1500 ? 2 : 1
      pw = [(w - 80) / n - 40, 700].min
      n.times do |i|
        cx = n == 1 ? 0 : (i.zero? ? -w / 4.0 : w / 4.0)
        fw_place_pillow(e, "#{words['pillow']} #{i + 1}", mat['linen'], pw, 420, 170, cx, y1 - 190, 500, 22)
        fw_place_pillow(e, "#{words['pillow']} #{n + i + 1}", mat['pillow'], pw * 0.78, 380, 150, cx, y1 - 330, 505, 26)
      end
      fw_place_pillow(e, "#{words['pillow']} #{2 * n + 1}", mat['pillow2'], 420, 300, 130, 0, y1 - 450, 520, 30) if n == 2
    end

    # Bedside table with two drawers; decor = a table lamp on it.
    def self.fw_nightstand(e, w, d, h, mat, words, decor)
      x0 = -w / 2.0
      y0 = -d / 2.0
      [[x0 + 35, y0 + 35], [-x0 - 35, y0 + 35], [x0 + 35, -y0 - 35], [-x0 - 35, -y0 - 35]].each_with_index do |(x, y), i|
        fw_board(e, "#{words['leg']} #{i + 1}", mat['metal'], [x - 12, y - 12, 0], [x + 12, y + 12, 130], 2)
      end
      fw_board(e, words['body'], mat['wood'], [x0, y0 + 16, 125], [-x0, -y0, h], 5)
      zm = (125 + h) / 2.0
      [[129, zm - 2], [zm + 2, h - 6]].each_with_index do |(za, zb), i|
        fw_board(e, "#{words['drawer']} #{i + 1}", mat['front'], [x0 + 4, y0, za], [-x0 - 4, y0 + 19, zb], 2)
        fw_board(e, "#{words['handle']} #{i + 1}", mat['metal'], [-60, y0 - 14, zb - 30], [60, y0, zb - 20], 2)
      end
      fw_table_lamp(e, 0, 20, h, mat, words) if decor
    end

    def self.fw_table_lamp(e, x, y, z, mat, words)
      fw_lathe(e, words['lamp_base'], mat['metal'], x, y, [[0, z], [75, z], [70, z + 14], [12, z + 22], [10, z + 260], [0, z + 260]], 32)
      fw_lathe(e, words['shade'], mat['shade'], x, y, [[0, z + 250], [125, z + 250], [150, z + 450], [0, z + 450]], 40)
    end

    # Wardrobe with hinged doors about 500 wide, tall handles at the meeting stiles, a recessed plinth.
    def self.fw_wardrobe(e, w, d, h, mat, words)
      x0 = -w / 2.0
      y0 = -d / 2.0
      fw_board(e, words['plinth'], mat['wood_dark'], [x0 + 15, y0 + 55, 0], [-x0 - 15, -y0, 82], 2)
      fw_board(e, words['body'], mat['wood'], [x0, y0 + 20, 80], [-x0, -y0, h], 4)
      n = fw_fronts(e, words['door'], mat['front'], x0, -x0, y0, 84, h - 3, 500)
      dw = w / n
      n.times do |i|
        hx = x0 + (i.even? ? (i + 1) * dw - 38 : i * dw + 38)
        hx = x0 + (i + 1) * dw - 38 if n == 1
        fw_board(e, "#{words['handle']} #{i + 1}", mat['metal'], [hx - 7, y0 - 22, 950], [hx + 7, y0, 1250], 3)
      end
    end

    def self.fw_dining_table(e, w, d, h, mat, words)
      x0 = -w / 2.0
      y0 = -d / 2.0
      fw_rounded_box(e, words['tabletop'], mat['wood'], [x0, y0, h - 38], [-x0, -y0, h], 12)
      [[x0 + 110, y0 + 90], [-x0 - 110, y0 + 90], [x0 + 110, -y0 - 90], [-x0 - 110, -y0 - 90]].each_with_index do |(x, y), i|
        fw_board(e, "#{words['leg']} #{i + 1}", mat['wood_dark'], [x - 32, y - 32, 0], [x + 32, y + 32, h - 38], 6)
      end
      fw_board(e, words['apron'], mat['wood_dark'], [x0 + 130, y0 + 110, h - 110], [-x0 - 130, -y0 - 110, h - 38], 3)
    end

    # Upholstered dining chair 460 x 520, seat at 470, back to h. Front (the knees) at -Y.
    def self.fw_dining_chair(e, h, mat, words)
      [[-190, -210], [190, -210], [-190, 215], [190, 215]].each_with_index do |(x, y), i|
        fw_board(e, "#{words['leg']} #{i + 1}", mat['wood_dark'], [x - 16, y - 16, 0], [x + 16, y + 16, i < 2 ? 420 : 470], 3)
      end
      fw_rounded_box(e, words['seat'], mat['fabric'], [-225, -245, 400], [225, 225, 475], 26)
      fw_rounded_box(e, words['back'], mat['fabric'], [-215, 185, 440], [215, 250, h], 26, Geom::Transformation.rotation(ORIGIN, X_AXIS, -6.degrees))
    end

    def self.fw_bar_stool(e, h, mat, words)
      fw_lathe(e, words['base'], mat['metal'], 0, 0, [[0, 0], [205, 0], [200, 10], [30, 26], [0, 26]], 40)
      fw_lathe(e, words['column'], mat['metal'], 0, 0, [[0, 20], [22, 20], [22, h - 70], [0, h - 70]], 20)
      fw_lathe(e, words['foot'], mat['metal'], 0, 0, [[0, 290], [165, 290], [165, 304], [0, 304]], 32)
      fw_lathe(e, words['seat'], mat['fabric'], 0, 0, fw_rounded_cyl(185, h - 75, h, 28))
    end

    # Kitchen run against the wall at +Y: base units with a worktop, sink and hob, a splashback, wall units and a hood;
    # opt fridge = 'left' / 'right' puts a tall fridge at that end. h = the top of the wall units.
    def self.fw_kitchen_run(e, w, d, h, mat, words, opt)
      x0 = -w / 2.0
      x1 = w / 2.0
      y0 = -d / 2.0
      y1 = d / 2.0
      xa = x0
      xb = x1
      fridge = opt['fridge'].to_s
      if %w[left right].include?(fridge) && w >= 1900
        fa = fridge == 'left' ? x0 : x1 - 700
        xa += 700 if fridge == 'left'
        xb -= 700 if fridge == 'right'
        fw_board(e, words['fridge'], mat['steel'], [fa + 4, y0 + 10, 0], [fa + 696, y1, [2000, h].min], 12)
        fw_board(e, "#{words['fridge']} #{words['joint']}", mat['metal'], [fa + 10, y0 + 6, 1090], [fa + 690, y0 + 12, 1098], 1)
        hx = fridge == 'left' ? fa + 640 : fa + 60
        [[420, 1040], [1150, 1700]].each_with_index do |(za, zb), i|
          fw_board(e, "#{words['handle']} F#{i + 1}", mat['metal'], [hx - 8, y0 - 22, za], [hx + 8, y0 + 10, zb], 3)
        end
      end
      top = 880.0
      fw_board(e, words['plinth'], mat['wood_dark'], [xa, y0 + 60, 0], [xb, y1, 102], 2)
      fw_board(e, words['body'], mat['wood'], [xa, y0 + 20, 100], [xb, y1, top - 38], 3)
      fw_board(e, words['joint'], mat['metal'], [xa + 2, y0 + 8, top - 78], [xb - 2, y0 + 20, top - 38], 1) # shadow gap under the worktop
      fw_fronts(e, words['door'], mat['front'], xa, xb, y0, 104, top - 80, 600)
      fw_board(e, words['worktop'], mat['stone'], [xa, y0 - 18, top - 38], [xb, y1, top], 5)
      len = xb - xa
      sx = xa + [len * 0.28, 420].max
      hx = xb - [len * 0.28, 420].max
      hx = nil if len < 1500
      if opt['sink'] != false
        fw_board(e, words['sink'], mat['steel'], [sx - 270, -190, top - 2], [sx + 270, 200, top + 3], 2)
        fw_board(e, "#{words['sink']} #{words['bowl']}", mat['metal'], [sx - 235, -160, top + 1], [sx + 235, 150, top + 4], 2)
        fw_tube(e, words['tap'], mat['steel'], [[sx, 245, top], [sx, 245, top + 260], [sx, 215, top + 315], [sx, 130, top + 325], [sx, 85, top + 280]],
                [13, 12, 11, 11, 11], 12)
      end
      if hx && opt['hob'] != false
        fw_board(e, words['hob'], mat['screen'], [hx - 290, -245, top], [hx + 290, 245, top + 6], 2)
        [[-145, -110, 75], [145, -110, 95], [-145, 115, 95], [145, 115, 75]].each_with_index do |(dx, dy, r), i|
          fw_lathe(e, "#{words['ring']} #{i + 1}", mat['steel'], hx + dx, dy, [[0, top + 6], [r, top + 6], [r, top + 7.5], [0, top + 7.5]], 32)
        end
      end
      return if opt['wall_cabinets'] == false || h < 1900
      fw_board(e, words['splashback'], mat['stone'], [xa, y1 - 12, top], [xb, y1, 1480], 2)
      fw_board(e, words['wall_unit'], mat['wood'], [xa, y1 - 340, 1480], [xb, y1, h], 3)
      fw_fronts(e, words['wall_door'], mat['front'], xa, xb, y1 - 360, 1484, h - 3, 600)
      fw_board(e, words['light'], mat['shade'], [xa + 30, y1 - 300, 1474], [xb - 30, y1 - 270, 1480], 1)
      fw_board(e, words['hood'], mat['steel'], [hx - 300, y1 - 500, 1420], [hx + 300, y1, 1480], 4) if hx && opt['hob'] != false
    end

    # Island: storage towards +Y, an overhang for stools at -Y.
    def self.fw_kitchen_island(e, w, d, h, mat, words)
      x0 = -w / 2.0
      y0 = -d / 2.0
      fw_board(e, words['plinth'], mat['wood_dark'], [x0 + 30, y0 + 330, 0], [-x0 - 30, -y0 - 50, 102], 2)
      fw_board(e, words['body'], mat['wood'], [x0, y0 + 280, 100], [-x0, -y0 - 20, h - 40], 3)
      fw_fronts(e, words['door'], mat['front'], x0, -x0, -y0 - 20, 104, h - 80, 600)
      fw_board(e, words['panel'], mat['front'], [x0 + 2, y0 + 262, 104], [-x0 - 2, y0 + 281, h - 44], 2)
      fw_board(e, words['worktop'], mat['stone'], [x0 - 25, y0, h - 40], [-x0 + 25, -y0, h], 5)
    end

    # Low media console hung at 220, a wall panel behind and a screen; decor = a vase and books on it.
    def self.fw_tv_unit(e, w, d, h, mat, words, opt, decor)
      x0 = -w / 2.0
      y0 = -d / 2.0
      y1 = d / 2.0
      fw_board(e, words['body'], mat['wood'], [x0, y0 + 18, 220], [-x0, y1, h], 4)
      fw_fronts(e, words['door'], mat['front'], x0, -x0, y0, 224, h - 22, w / [(w / 600).round, 2].max)
      fw_board(e, words['tabletop'], mat['wood'], [x0 - 8, y0 - 6, h - 20], [-x0 + 8, y1, h], 3)
      return if opt['tv'] == false
      tw = [1450.0, w - 300].min
      th = tw * 0.5625
      zc = 1150.0
      zc = h + 110 + th / 2 if zc - th / 2 < h + 110 # a tall console: the screen stays above it
      pw = [tw / 2 + 180, w / 2.0].min
      fw_board(e, words['panel'], mat['wood_dark'], [-pw, y1 - 22, h + 40], [pw, y1, zc + th / 2 + 260], 3)
      fw_board(e, words['screen'], mat['screen'], [-tw / 2, y1 - 62, zc - th / 2], [tw / 2, y1 - 22, zc + th / 2], 6)
      return unless decor
      fw_lathe(e, words['vase'], mat['ceramic'], x0 + 190, 0, [[0, h], [45, h], [80, h + 90], [70, h + 200], [34, h + 260], [38, h + 290], [0, h + 290]], 32)
      [[0, 34, mat['pillow2']], [34, 62, mat['canvas']], [62, 84, mat['throw']]].each_with_index do |(za, zb, m), i|
        b = fw_board(e, "#{words['book']} #{i + 1}", m, [-x0 - 420, -110, h + za], [-x0 - 160, 70, h + zb], 2)
        b.transform!(Geom::Transformation.rotation(fw_pt(-x0 - 290, 0, 0), Z_AXIS, (i * 7 - 6).degrees))
      end
    end

    def self.fw_rug(e, w, d, mat, words)
      fw_board(e, words['rug'], mat['rug'], [-w / 2.0, -d / 2.0, 0], [w / 2.0, d / 2.0, 12], 5)
      fw_board(e, words['border'], mat['pillow'], [-w / 2.0 + 90, -d / 2.0 + 90, 11], [w / 2.0 - 90, d / 2.0 - 90, 13.5], 1)
    end

    def self.fw_floor_lamp(e, h, mat, words)
      fw_lathe(e, words['lamp_base'], mat['metal'], 0, 0, [[0, 0], [160, 0], [155, 14], [14, 22], [0, 22]], 40)
      fw_lathe(e, words['column'], mat['metal'], 0, 0, [[0, 20], [11, 20], [11, h - 250], [0, h - 250]], 16)
      fw_lathe(e, words['shade'], mat['shade'], 0, 0, [[0, h - 290], [175, h - 290], [215, h], [0, h]], 48)
    end

    # Pendant: position = the point on the ceiling; it hangs `drop` below it.
    def self.fw_pendant(e, drop, mat, words)
      fw_lathe(e, words['rose'], mat['metal'], 0, 0, [[0, -24], [55, -24], [55, 0], [0, 0]], 24)
      fw_lathe(e, words['cord'], mat['metal'], 0, 0, [[0, -drop + 200], [4, -drop + 200], [4, -22], [0, -22]], 8)
      fw_lathe(e, words['shade'], mat['shade'], 0, 0,
               [[0, -drop], [170, -drop], [185, -drop + 20], [160, -drop + 110], [90, -drop + 190], [28, -drop + 215], [0, -drop + 215]], 48)
    end

    def self.fw_toilet(e, mat, words)
      fw_rounded_box(e, words['cistern'], mat['ceramic'], [-190, 170, 400], [190, 345, 790], 30)
      fw_lathe(e, words['button'], mat['steel'], 0, 258, [[0, 790], [26, 790], [26, 796], [0, 796]], 20)
      sc = Geom::Transformation.scaling(ORIGIN, 1.0, 1.32, 1.0)
      b = fw_lathe(e, words['bowl'], mat['ceramic'], 0, 0, [[0, 0], [150, 0], [165, 60], [188, 300], [192, 395], [0, 395]], 40)
      b.transform!(Geom::Transformation.translation(fw_pt(0, -65, 0)) * sc)
      s = fw_lathe(e, words['lid'], mat['ceramic'], 0, 0, fw_rounded_cyl(198, 393, 422, 10))
      s.transform!(Geom::Transformation.translation(fw_pt(0, -65, 0)) * sc)
    end

    # Wall-hung vanity with a counter-top basin, a tap and (opt mirror, default yes) a mirror on the wall at +Y.
    def self.fw_vanity(e, w, d, h, mat, words, opt)
      x0 = -w / 2.0
      y0 = -d / 2.0
      y1 = d / 2.0
      fw_board(e, words['body'], mat['wood'], [x0, y0 + 18, 320], [-x0, y1, h - 30], 4)
      fw_fronts(e, words['drawer'], mat['front'], x0, -x0, y0, 324, h - 34, w > 1100 ? 600 : 1000)
      fw_board(e, words['worktop'], mat['stone'], [x0 - 6, y0 - 8, h - 30], [-x0 + 6, y1, h], 4)
      fw_lathe(e, words['basin'], mat['ceramic'], 0, -20,
               [[0, h], [140, h], [205, h + 95], [214, h + 125], [200, h + 125], [150, h + 45], [0, h + 35]], 48)
      fw_tube(e, words['tap'], mat['steel'], [[0, y1 - 55, h], [0, y1 - 55, h + 230], [0, y1 - 85, h + 270], [0, y1 - 160, h + 270], [0, y1 - 185, h + 240]],
              [12, 11, 10, 10, 10], 12)
      return if opt['mirror'] == false
      fw_board(e, words['mirror'], mat['mirror'], [x0 + 40, y1 - 18, h + 230], [-x0 - 40, y1, h + 1050], 3)
      fw_board(e, words['light'], mat['shade'], [x0 + 40, y1 - 40, h + 1062], [-x0 - 40, y1, h + 1085], 3)
    end

    # Shower in the corner at +X, +Y: tray, glass to the front (-Y) and to the open side (-X), a column with a head.
    def self.fw_shower(e, w, d, h, mat, words)
      x0 = -w / 2.0
      y0 = -d / 2.0
      fw_board(e, words['tray'], mat['ceramic'], [x0, y0, 0], [-x0, -y0, 40], 8)
      fw_board(e, "#{words['glass']} 1", mat['glass'], [x0 + 8, y0 + 8, 40], [-x0, y0 + 18, h], 2)
      fw_board(e, "#{words['glass']} 2", mat['glass'], [x0 + 8, y0 + 18, 40], [x0 + 18, -y0 - d * 0.45, h], 2)
      fw_board(e, words['handle'], mat['steel'], [-40, y0 - 22, 950], [-26, y0 + 8, 1250], 3)
      fw_tube(e, words['column'], mat['steel'], [[-x0 - 70, -y0 - 60, 1000], [-x0 - 70, -y0 - 60, h + 60], [-x0 - 110, -y0 - 100, h + 100], [-x0 - 260, -y0 - 250, h + 100]],
              [12, 12, 11, 11], 12)
      fw_lathe(e, words['head'], mat['steel'], -x0 - 260, -y0 - 250, [[0, h + 70], [125, h + 70], [125, h + 82], [20, h + 95], [0, h + 95]], 40)
    end

    def self.fw_desk(e, w, d, h, mat, words)
      x0 = -w / 2.0
      y0 = -d / 2.0
      fw_board(e, words['tabletop'], mat['wood'], [x0, y0, h - 30], [-x0, -y0, h], 6)
      fw_board(e, "#{words['panel']} 1", mat['wood_dark'], [x0 + 20, y0 + 40, 0], [x0 + 45, -y0 - 20, h - 30], 3)
      fw_board(e, words['body'], mat['wood'], [-x0 - 440, y0 + 58, 90], [-x0 - 20, -y0 - 20, h - 30], 3)
      fw_board(e, words['plinth'], mat['wood_dark'], [-x0 - 430, y0 + 80, 0], [-x0 - 30, -y0 - 30, 92], 2)
      zs = [94, (h - 30 + 94) / 2.0, h - 34]
      2.times do |i|
        fw_board(e, "#{words['drawer']} #{i + 1}", mat['front'], [-x0 - 438, y0 + 40, zs[i] + 2], [-x0 - 22, y0 + 59, zs[i + 1] - 2], 2)
        fw_board(e, "#{words['handle']} #{i + 1}", mat['metal'], [-x0 - 290, y0 + 26, zs[i + 1] - 34], [-x0 - 170, y0 + 40, zs[i + 1] - 24], 2)
      end
      fw_board(e, "#{words['panel']} 2", mat['wood_dark'], [x0 + 45, -y0 - 60, h - 330], [-x0 - 440, -y0 - 40, h - 30], 3)
    end

    # Curtain w wide, h high, in soft folds, under a rail; it hangs in the plane y = 0 (put it 80 mm off the wall).
    def self.fw_curtain(e, w, h, mat, words)
      n = [(w / 35.0).round, 8].max
      verts = []
      (0..n).each do |i|
        x = -w / 2.0 + w * i / n
        y = 42 * Math.sin(2 * Math::PI * x / 150.0) + 9 * Math.sin(2 * Math::PI * x / 61.0)
        verts << [x, y, 12] << [x, y * 0.85, h - 35]
      end
      faces = (0...n).map { |i| [2 * i, 2 * i + 2, 2 * i + 3, 2 * i + 1] }
      fw_mesh(e, words['curtain'], mat['curtain'], verts, faces, true, mat['curtain'])
      fw_board(e, words['rail'], mat['metal'], [-w / 2.0 - 40, -14, h - 34], [w / 2.0 + 40, 14, h - 8], 3)
    end

    # Framed picture hanging on the wall at +Y: its lower edge at z = 0 (give position z = the height of that edge).
    def self.fw_wall_art(e, w, h, mat, words)
      fw_board(e, words['frame'], mat['metal'], [-w / 2.0, -26, 0], [w / 2.0, 0, h], 3)
      fw_board(e, words['canvas'], mat['canvas'], [-w / 2.0 + 22, -29, 22], [w / 2.0 - 22, -24, h - 22], 1)
      mr = [h, w].min * 0.2
      fw_lathe(e, "#{words['motif']} 1", mat['pillow2'], 0, 0, [[0, 0], [mr, 0], [mr, 2], [0, 2]], 40).transform!(
        Geom::Transformation.translation(fw_pt(-w * 0.12, -29, h * 0.56)) * Geom::Transformation.rotation(ORIGIN, X_AXIS, 90.degrees)
      )
      fw_board(e, "#{words['motif']} 2", mat['throw'], [w * 0.02, -31.5, h * 0.2], [w * 0.3, -29.5, h * 0.5], 1)
    end

    # One piece of furniture built in `ents` (see cmd_insert_furniture for the parameters). sh = what several pieces
    # share (language, material names and colours by role, a transformation into the coordinates of `ents`).
    def self.fw_insert(m, ents, p, sh = {})
      type = p['type'].to_s
      raise ArgumentError, "type must be one of: #{FW_TYPES.join(', ')}" unless FW_TYPES.include?(type)
      size = p['size'].is_a?(Hash) ? p['size'] : {}
      dim = lambda do |k, d, lo|
        v = size[k].nil? ? d : num(size[k], "size.#{k}")
        raise ArgumentError, "size.#{k} must be at least #{lo} mm" if v < lo
        v.to_f
      end
      opt = p['options'].is_a?(Hash) ? p['options'] : {}
      lang = (p['language'] || sh['language']) == 'vi' ? 'vi' : 'en'
      labels = (sh['labels'].is_a?(Hash) ? sh['labels'] : {}).merge(p['labels'].is_a?(Hash) ? p['labels'] : {})
      words = Hash.new { |h, k| h[k] = k.to_s.tr('_', ' ') }.merge(FW_WORDS[lang]).merge(labels.reject { |_, v| v.to_s.empty? })
      given = (sh['materials'].is_a?(Hash) ? sh['materials'] : {}).merge(p['materials'].is_a?(Hash) ? p['materials'] : {})
      colors = (sh['material_colors'].is_a?(Hash) ? sh['material_colors'] : {}).merge(p['material_colors'].is_a?(Hash) ? p['material_colors'] : {})
      pos = point(p['position'] || [0, 0, 0])
      rot = p['rotation_deg'].to_f
      decor = p['decor'] == true
      mats = Hash.new do |h, role|
        name = given[role].to_s.empty? ? (FW_NAMES[lang][role] || role.to_s) : given[role].to_s
        fresh = named(m.materials, name).nil?
        mt = get_material(name, colors[role].to_s.empty? ? (FW_COLORS[role] || '#b0b0b0') : colors[role].to_s)
        mt.alpha = 0.35 if fresh && role == 'glass'
        h[role] = mt
      end
      g = ents.add_group
      e = g.entities
      scale = [1.0, 1.0, 1.0]
      leaves = 0
      case type
      when 'sofa_track_arm'
        w = dim.call('width', 2200, 1000)
        d = dim.call('depth', 950, 700)
        seats = (size['seats'] || (w < 1500 ? 1 : (w < 1900 ? 2 : 3))).to_i
        raise ArgumentError, 'size.seats must be 1 to 5' unless seats.between?(1, 5)
        fw_sofa(e, w, d, seats, mats, words)
        scale[2] = dim.call('height', 820, 600) / 820.0
      when 'swivel_lounge_chair'
        k = dim.call('width', 780, 500) / 780.0
        scale = [k, k, dim.call('height', 830, 600) / 830.0]
        fw_chair(e, mats, words)
      when 'round_glass_coffee_table'
        k = dim.call('diameter', 900, 400) / 900.0
        scale = [k, k, dim.call('height', 430, 250) / 430.0]
        fw_table(e, mats, words, decor)
      when 'potted_tree_ficus'
        k = dim.call('height', 2050, 800) / 2050.0
        scale = [k, k, k]
        leaves = fw_plant(e, mats, words, (p['seed'] || 11).to_i, words['leaf'])
      when 'pillow'
        w = dim.call('width', 440, 150)
        h = dim.call('height', 420, 150)
        t = dim.call('thickness', 150, 40)
        v, f = fw_pillow_mesh(w, h, t)
        fw_mesh(e, words['pillow'], mats['pillow'], v, f).transform!(Geom::Transformation.translation(fw_pt(0, 0, h / 2.0)))
      when 'bed'
        fw_bed(e, dim.call('width', 1600, 800), dim.call('length', 2000, 1800), dim.call('height', 1100, 600), mats, words)
      when 'nightstand'
        fw_nightstand(e, dim.call('width', 480, 300), dim.call('depth', 400, 300), dim.call('height', 480, 350), mats, words, decor)
      when 'wardrobe'
        fw_wardrobe(e, dim.call('width', 1800, 450), dim.call('depth', 600, 400), dim.call('height', 2400, 1500), mats, words)
      when 'dining_table'
        fw_dining_table(e, dim.call('width', 1600, 700), dim.call('depth', 850, 600), dim.call('height', 750, 600), mats, words)
      when 'dining_chair'
        fw_dining_chair(e, dim.call('height', 820, 700), mats, words)
      when 'bar_stool'
        fw_bar_stool(e, dim.call('height', 680, 450), mats, words)
      when 'kitchen_run'
        fw_kitchen_run(e, dim.call('width', 3000, 900), dim.call('depth', 600, 500), dim.call('height', 2250, 880), mats, words, opt)
      when 'kitchen_island'
        fw_kitchen_island(e, dim.call('width', 1800, 1000), dim.call('depth', 900, 700), dim.call('height', 900, 800), mats, words)
      when 'tv_unit'
        fw_tv_unit(e, dim.call('width', 1800, 900), dim.call('depth', 400, 300), dim.call('height', 480, 350), mats, words, opt, decor)
      when 'rug'
        fw_rug(e, dim.call('width', 2400, 600), dim.call('depth', 1600, 400), mats, words)
      when 'floor_lamp'
        fw_floor_lamp(e, dim.call('height', 1600, 1000), mats, words)
      when 'pendant_lamp'
        fw_pendant(e, dim.call('drop', 900, 300), mats, words)
      when 'toilet'
        fw_toilet(e, mats, words)
      when 'vanity'
        fw_vanity(e, dim.call('width', 900, 500), dim.call('depth', 500, 380), dim.call('height', 850, 700), mats, words, opt)
      when 'shower'
        fw_shower(e, dim.call('width', 900, 700), dim.call('depth', 900, 700), dim.call('height', 2000, 1800), mats, words)
      when 'desk'
        fw_desk(e, dim.call('width', 1400, 900), dim.call('depth', 600, 450), dim.call('height', 750, 650), mats, words)
      when 'curtain'
        fw_curtain(e, dim.call('width', 2000, 300), dim.call('height', 2600, 500), mats, words)
      when 'wall_art'
        fw_wall_art(e, dim.call('width', 900, 200), dim.call('height', 600, 200), mats, words)
      end
      place = Geom::Transformation.translation(pos) * Geom::Transformation.rotation(ORIGIN, Z_AXIS, rot.degrees) *
              Geom::Transformation.scaling(ORIGIN, scale[0], scale[1], scale[2])
      g.transformation = sh['into'] ? sh['into'] * place : place
      g.name = p['name'].to_s.empty? ? words[type].to_s.sub(/\A./) { |c| c.upcase } : p['name'].to_s
      tag = get_tag(p['tag'], p['tag_style'])
      g.layer = tag if tag
      r = entity_summary(g).merge('type' => type, 'parts' => e.count { |x| x.is_a?(Sketchup::Group) },
                                  'materials' => mats.values.map { |x| utf8(x.display_name) }.uniq)
      r['leaves'] = leaves if type == 'potted_tree_ficus'
      r
    end

    def self.cmd_insert_furniture(p)
      with_operation('insert_furniture') do |m|
        old_layer = m.active_layer
        m.active_layer = m.layers[0] # the parts stay Untagged, whatever tag is active; only the group gets the tag
        begin
          fw_insert(m, m.active_entities, p)
        ensure
          m.active_layer = old_layer if old_layer && old_layer.valid?
        end
      end
    end

    # The untagged group with this name, at the top level or inside untagged groups (levels): [group, the
    # transformation of what holds it].
    def self.fw_find_room(ents, name, tr, depth)
      groups = ents.grep(Sketchup::Group).select { |x| untagged?(x.layer) }
      hit = groups.find { |x| nfc(x.name).strip == name }
      return [hit, tr] if hit
      return [nil, tr] if depth >= 3
      groups.each do |g|
        next if g.name.to_s.strip.empty?
        r = fw_find_room(g.entities, name, tr * g.transformation, depth + 1)
        return r if r[0]
      end
      [nil, tr]
    end

    # Several pieces in one Undo step (the furniture of a room, laid out by the server): items = the parameters of
    # insert_furniture; language, materials, material_colors and labels given here are shared by all of them. room =
    # the name of the room group (an untagged group at the top level, as create_room makes): the pieces go into it,
    # or into a new group of that name.
    def self.cmd_furnish(p)
      items = p['items']
      raise ArgumentError, 'items must be a list of furniture' unless items.is_a?(Array) && !items.empty?
      raise ArgumentError, 'at most 200 items' if items.size > 200
      with_operation('furnish') do |m|
        old_layer = m.active_layer
        m.active_layer = m.layers[0]
        begin
          ents = m.active_entities
          sh = { 'language' => p['language'], 'materials' => p['materials'], 'material_colors' => p['material_colors'], 'labels' => p['labels'] }
          room = nil
          name = p['room'].to_s.strip
          unless name.empty?
            room, outer = fw_find_room(m.entities, nfc(name), IDENTITY, 0)
            if room.nil?
              room = m.entities.add_group
              room.name = name
              outer = IDENTITY
            end
            room.make_unique if room.respond_to?(:make_unique) && room.definition.instances.size > 1
            ents = room.entities
            sh['into'] = (outer * room.transformation).inverse
          end
          built = items.map { |it| fw_insert(m, ents, it, sh) }
          r = { 'items' => built, 'count' => built.size }
          r['room'] = entity_summary(room) if room
          r
        ensure
          m.active_layer = old_layer if old_layer && old_layer.valid?
        end
      end
    end

    # ------------------------------------------------------------------
    # Menu
    # ------------------------------------------------------------------
    unless file_loaded?(__FILE__)
      menu = UI.menu('Extensions').add_submenu('SU MCP Bridge')
      id_on = menu.add_item('Start server') { start(true) }
      menu.set_validation_proc(id_on) { running? ? MF_GRAYED : MF_ENABLED }
      id_off = menu.add_item('Stop server') { stop }
      menu.set_validation_proc(id_off) { running? ? MF_ENABLED : MF_GRAYED }
      menu.add_item('Status') { UI.messagebox(status_report) }
      menu.add_item('Open log file') { open_log }
      menu.add_item('Change port...') { change_port_dialog }
      id_rb = menu.add_item('Allow Ruby code (run_ruby)') { Sketchup.write_default('SuMcp', 'run_ruby', !ruby_on?) }
      menu.set_validation_proc(id_rb) { ruby_on? ? MF_CHECKED : MF_UNCHECKED }
      id_au = menu.add_item('Require access token') do
        Sketchup.write_default('SuMcp', 'auth', !auth_on?)
        make_token if running?
      end
      menu.set_validation_proc(id_au) { auth_on? ? MF_CHECKED : MF_UNCHECKED }
      file_loaded(__FILE__)
      start
    end
  end
end
